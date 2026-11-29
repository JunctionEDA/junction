// sch-item-box.ts — the box a schematic item is keyed by in its screen's EE_RTREE (eeschema/sch_rtree.h insert():
// GetBoundingBox() inflated by GetPenWidth()), in integer schematic IUs (100 nm), as KiCad has it when the item is
// Appended while the schematic is read (connectivity clean, no net yet: GetEffectiveNetClass() is the project's
// Default netclass).  The ported types return their exact box and pen; the others return null and the caller keys them
// by their drawn extent (rescue-symbols-logic.ts treeBox).
import type { Box } from "./sch-rtree";
import { angleOf, libShapeBox, shapeWidth } from "./sch-shape-box";
import { BOX2I, angCos, angSin, idiv, kiRound, normDeg, rotatePoint } from "./sch-text-box";
import { sheetKey, symbolKey, tableKey, textBoxKey, textItemKey, type ItemCtx } from "./sch-text-items";

const K = (): KiCadCanvasApi => (globalThis as unknown as { KiCadCanvas: KiCadCanvasApi }).KiCadCanvas;
export { kiRound };
/** parseInternalUnits: millimetres read from the file to IU (schIUScale.IU_PER_MM = 1e4), KiROUND. */
export const iu = (mm: unknown): number => kiRound(Number(mm) * 1e4);
const milsToIU = (mils: number): number => mils * 254;   // schIUScale.MilsToIU: IU_PER_MILS = 254

/** The project values the boxes read: the Default netclass' wire and bus widths, the default line width and the
 *  junction dot size (SCHEMATIC_SETTINGS::GetJunctionSize). */
export interface BoxSettings {
  wireWidth: number; busWidth: number; defaultLineWidth: number; junctionSize: number;
  /** SCHEMATIC_SETTINGS m_TextOffsetRatio, m_LabelSizeRatio, m_IntersheetRefsPrefix / Suffix, m_MaxError */
  textOffsetRatio: number; labelSizeRatio: number; intersheetPrefix: string; intersheetSuffix: string; maxError: number;
}
/** junction_size_mult_list (schematic_settings.cpp) */
const JUNCTION_SIZE_MULT = [0.0, 1.7, 4.0, 6.0, 9.0, 12.0];
/**
 * From the project file: net_settings.classes "Default" wire_width / bus_width (mils; NETCLASS defaults
 * DEFAULT_WIRE_WIDTH_MILS 6, DEFAULT_BUS_WIDTH_MILS 12), schematic.drawing.default_line_thickness (mils, default
 * DEFAULT_LINE_WIDTH_MILS 6) and junction_size_choice (default 3); GetJunctionSize = max( KiROUND( wire width *
 * mult ), 1 ).
 */
export function boxSettings(project?: Record<string, unknown> | null): BoxSettings {
  const o = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? v as Record<string, unknown> : {});
  const ns = o(o(project).net_settings), classes = Array.isArray(ns.classes) ? ns.classes as Record<string, unknown>[] : [];
  const def = classes.find((c) => o(c).name === "Default") || {};
  const drawing = o(o(o(project).schematic).drawing);
  const n = (v: unknown, d: number): number => (typeof v === "number" && isFinite(v) ? v : d);
  const wireWidth = milsToIU(n(def.wire_width, 6)), busWidth = milsToIU(n(def.bus_width, 12));
  const choice = Math.min(5, Math.max(0, Math.trunc(n(drawing.junction_size_choice, 3))));
  // text_offset_ratio / label_size_ratio: PARAM( …, 0.15 / 0.375, 0, 2 ); the intersheet references' prefix "[" and
  // suffix "]"; m_MaxError ARC_LOW_DEF_MM x IU_PER_MM (200 IU, not a project setting)
  const ratio = (v: unknown, d: number): number => { const x = n(v, d); return x < 0 || x > 2 ? d : x; };
  const sv = (v: unknown, d: string): string => (typeof v === "string" ? v : d);
  return { wireWidth, busWidth, defaultLineWidth: kiRound(n(drawing.default_line_thickness, 6) * 254), junctionSize: Math.max(kiRound(wireWidth * JUNCTION_SIZE_MULT[choice]), 1),
    textOffsetRatio: ratio(drawing.text_offset_ratio, 0.15), labelSizeRatio: ratio(drawing.label_size_ratio, 0.375),
    intersheetPrefix: sv(drawing.intersheets_ref_prefix, "["), intersheetSuffix: sv(drawing.intersheets_ref_suffix, "]"), maxError: kiRound(0.02 * 1e4) };
}
export const DEFAULT_BOX_SETTINGS: BoxSettings = boxSettings(null);

/** BOX2I( pos ).Inflate( d ) */
const around = (x: number, y: number, d: number): Box => [x - d, y - d, 2 * d, 2 * d];
/** The stroke width as read: a (stroke …) is parsed into the parser's STROKE_PARAMS( MilsToIU( DEFAULT_LINE_WIDTH_MILS ) )
 *  (6 mils unless it has a (width …)); without one the item keeps its constructor's 0. */
const strokeWidth = (n: SNode): number => { const st = K().kid(n, "stroke"); if (!st) return 0; const w = K().kid(st, "width"); return w ? iu(w[1]) : milsToIU(6); };
const atIU = (n: SNode): [number, number] => { const a = K().kid(n, "at") || []; return [iu(a[1] ?? 0), iu(a[2] ?? 0)]; };

/** A line's ends as the parser reads them (pts: the first two points). */
export function linePoints(n: SNode): [[number, number], [number, number]] | null {
  const pts = K().kid(n, "pts"); if (!pts) return null;
  const xy = K().kids(pts, "xy"); if (xy.length < 2) return null;
  return [[iu(xy[0][1]), iu(xy[0][2])], [iu(xy[1][1]), iu(xy[1][2])]];
}

/**
 * SCH_LINE::GetPenWidth: a wire or bus of no width of its own takes its netclass' width (connectivity is clean while
 * the file is read: GetEffectiveNetClass()); any other line the schematic's default line width.
 */
export function linePen(kind: string, n: SNode, s: BoxSettings): number {
  const w = strokeWidth(n);
  if (w > 0) return w;
  return kind === "wire" ? s.wireWidth : kind === "bus" ? s.busWidth : s.defaultLineWidth;
}
/** SCH_LINE::GetBoundingBox: the ends' extent grown by half the pen (and one IU on the right and bottom). */
export function lineBox(a: [number, number], b: [number, number], pen: number): Box {
  const width = Math.trunc(pen / 2);
  const xmin = Math.min(a[0], b[0]) - width, ymin = Math.min(a[1], b[1]) - width;
  const xmax = Math.max(a[0], b[0]) + width + 1, ymax = Math.max(a[1], b[1]) + width + 1;
  return [xmin, ymin, xmax - xmin, ymax - ymin];
}
/** SCH_JUNCTION::GetBoundingBox: getEffectiveShape()'s radius about the position (pen 0, SCH_ITEM::GetPenWidth). */
export function junctionBox(x: number, y: number, diameter: number, s: BoxSettings): Box {
  let d = diameter !== 0 ? diameter : s.junctionSize;
  // clean connectivity: at least 170% of the connected (Default netclass) wire width, std::max<int> truncating
  if (d !== 1) d = Math.max(d, Math.trunc(s.wireWidth * 1.7));
  return around(x, y, Math.max(Math.trunc(d / 2), 1));
}

/**
 * The tree key of an item of the ported types: SCH_LINE (wire, bus, a two-point polyline without line endings),
 * SCH_JUNCTION, SCH_NO_CONNECT, SCH_BUS_WIRE_ENTRY, SCH_SHAPE rectangle, circle and polygon.  Null for any other item.
 */
/** What the boxes of text-bearing items and symbols depend on beyond the item: the document (library symbols, text
 *  variables), its file version and the stage of the open (sch-text-items.ts ItemCtx). */
export interface KeyContext { doc?: KDoc | null; version?: number; stage?: ItemCtx["stage"]; path?: string | null; lib?: SNode | null }
export function itemTreeKey(it: { kind: string; node: SNode }, s: BoxSettings = DEFAULT_BOX_SETTINGS, kc: KeyContext = {}): { box: Box; pen: number } | null {
  const n = it.node;
  const ctx = (): ItemCtx => ({ s, version: kc.version ?? Number((kc.doc as unknown as { version?: number } | null | undefined)?.version || 0), doc: kc.doc, stage: kc.stage || "final", path: kc.path, lib: kc.lib });
  const out = (k: { box: { arr: [number, number, number, number] }; pen: number } | null): { box: Box; pen: number } | null => (k ? { box: k.box.arr, pen: k.pen } : null);
  switch (it.kind) {
    case "wire": case "bus": case "polyline": {
      const p = linePoints(n); if (!p) return null;
      const xy = K().kids(K().kid(n, "pts") || [], "xy");
      if (it.kind === "polyline" && xy.length > 2) {
        // a SCH_SHAPE POLY: its points merged, Inflate( max( 0, width ) / 2 ); the pen GetStroke().GetWidth()
        const w = strokeWidth(n), half = Math.trunc(Math.max(0, w) / 2), xs = xy.map((q) => iu(q[1])), ys = xy.map((q) => iu(q[2]));
        const x0 = Math.min(...xs), y0 = Math.min(...ys);
        return { box: [x0 - half, y0 - half, Math.max(...xs) - x0 + 2 * half, Math.max(...ys) - y0 + 2 * half], pen: w };
      }
      // a two-point polyline is read as a graphic SCH_LINE, whose line endings widen the box (lineEndingsBox)
      const pen = linePen(it.kind, n, s);
      const box = lineBox(p[0], p[1], pen);
      if (it.kind === "polyline") { const eb = lineEndingsBox(n, p[0], p[1], pen); if (eb) return { box: mergeBox(box, eb), pen }; }
      return { box, pen };
    }
    case "junction": {
      const [x, y] = atIU(n), d = K().kid(n, "diameter");
      return { box: junctionBox(x, y, d ? iu(d[1]) : 0, s), pen: 0 };
    }
    case "no_connect": {
      // SCH_NO_CONNECT: pen max( default line width, 1 ); the box ( pen + m_size ) / 2 about the position, m_size
      // DEFAULT_NOCONNECT_SIZE (48 mils; the file has no size)
      const [x, y] = atIU(n), pen = Math.max(s.defaultLineWidth, 1);
      return { box: around(x, y, Math.trunc((pen + milsToIU(48)) / 2)), pen };
    }
    case "bus_entry": {
      // SCH_BUS_WIRE_ENTRY (the s-expression parser's only bus entry): pen the stroke's width, else (connectable,
      // clean) the netclass' wire width; the box BOX2I( m_pos ).SetEnd( m_pos + m_size ).Normalize() grown by pen / 2 + 1
      const [x, y] = atIU(n), sz = K().kid(n, "size") || [], ex = x + iu(sz[1] ?? 0), ey = y + iu(sz[2] ?? 0);
      const w = strokeWidth(n), pen = w > 0 ? w : s.wireWidth, d = Math.trunc(pen / 2) + 1;
      const x0 = Math.min(x, ex), y0 = Math.min(y, ey);
      return { box: [x0 - d, y0 - d, Math.abs(ex - x) + 2 * d, Math.abs(ey - y) + 2 * d], pen };
    }
    case "rectangle": case "circle": {
      // SCH_SHAPE::GetBoundingBox = EDA_SHAPE::getBoundingBox: the rectangle's corners (GetRectCorners merged) or the
      // circle's centre grown by GetRadius() (max( 1, KiROUND( |end - start| ) ), the parser's end being centre +
      // ( radius, 0 )), then Inflate( max( 0, width ) / 2 ) and Normalize; the pen is GetStroke().GetWidth()
      const w = strokeWidth(n), half = Math.trunc(Math.max(0, w) / 2);
      let b: Box;
      if (it.kind === "rectangle") {
        const a = K().kid(n, "start") || [], e = K().kid(n, "end") || [];
        const x0 = iu(a[1] ?? 0), y0 = iu(a[2] ?? 0), x1 = iu(e[1] ?? 0), y1 = iu(e[2] ?? 0);
        b = [Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0)];
      } else {
        const c = K().kid(n, "center") || [], r = Math.max(1, Math.abs(iu((K().kid(n, "radius") || [])[1] ?? 0)));
        b = around(iu(c[1] ?? 0), iu(c[2] ?? 0), r);
      }
      return { box: [b[0] - half, b[1] - half, b[2] + 2 * half, b[3] + 2 * half], pen: w };
    }
    case "arc": case "bezier": case "ellipse": case "ellipse_arc": {
      // SCH_SHAPE::GetBoundingBox (sch-shape-box.ts) and GetPenWidth = GetStroke().GetWidth()
      const b = libShapeBox(n, { maxError: s.maxError, version: ctx().version, lib: false });
      return b ? { box: b.arr, pen: shapeWidth(n) } : null;
    }
    case "rule_area": {
      // SCH_RULE_AREA is a SCH_SHAPE POLY: its (polyline (pts …)) outline, the stroke as its pen
      const poly = K().kid(n, "polyline"); if (!poly) return null;
      const b = libShapeBox(poly, { maxError: s.maxError, version: ctx().version, lib: false });
      return b ? { box: b.arr, pen: shapeWidth(poly) } : null;
    }
    case "text": case "label": case "global_label": case "hierarchical_label": case "directive_label": case "netclass_flag":
      return out(textItemKey(it as KItem, ctx()));
    case "text_box": return out(textBoxKey(n));
    case "table": return out(tableKey(n));
    case "sheet": return out(sheetKey(it as KItem, ctx()));
    case "symbol": return out(symbolKey(it as KItem, ctx()));
    case "image": return { box: bitmapBox(n, ctx().version), pen: 0 };
    // SCH_GROUP::GetBoundingBox when resolveGroups Appends it: no members yet (an unset BOX2I) grown by 10 mils
    case "group": return { box: [-milsToIU(10), -milsToIU(10), 2 * milsToIU(10), 2 * milsToIU(10)], pen: 0 };
    default: return null;
  }
}

/**
 * SCH_BITMAP::GetBoundingBox = REFERENCE_IMAGE::GetBoundingBox: BOX2I::ByCenter( m_pos, boundingSize() ), pen 0.
 * The state is parseImage's: SetImageScale( isnormal( s ) ? s : 1 ) (ignored when <= 0), ReadImageFile (wxImage's
 * pixel size; BITMAP_BASE::updatePPI from the PNG pHYs / JPEG JFIF / BMP header, canvas imageInfo), the pixel size
 * MilsToIU( 1000 ) / PPI (updatePixelSizeInIU), then the version's rescale through SetImageScale (ratio new / old,
 * scale * ratio).  BITMAP_BASE::GetSize: KiROUND( pixels * m_pixelSizeIu * m_scale ); boundingSize turns it by the
 * normalised orientation (swapped at 90 / 270, else |cos| / |sin| mixed and KiROUNDed).
 */
function bitmapBox(n: SNode, version: number): Box {
  const [x, y] = atIU(n);
  const sc = K().kid(n, "scale"), sv = sc ? Number(sc[1]) : 1;
  let scale = 1;
  const setImageScale = (v: number): void => { if (!(v > 0)) return; const ratio = v / scale; scale = scale * ratio; };
  setImageScale(Number.isFinite(sv) && sv !== 0 && Math.abs(sv) >= 2.2250738585072014e-308 ? sv : 1.0);
  const dataN = K().kid(n, "data");
  const kc = K() as unknown as { base64Bytes(b: unknown): Uint8Array };
  const info = dataN ? K().imageInfo(kc.base64Bytes(dataN.slice(1).map(String).join(""))) : null;
  if (!info || !(info.w > 0 && info.h > 0)) return [x, y, 0, 0];   // ReadImageFile failed: the parser throws
  const ppi = info.ppi;
  if (version <= 20230121) setImageScale(scale * ppi / 300.0);
  else if (version < 20260623) { const legacy = info.legacyPpi; if (legacy > 0 && ppi !== legacy) setImageScale(scale * ppi / legacy); }
  const factor = (254000 / ppi) * scale;
  let w = kiRound(info.w * factor), h = kiRound(info.h * factor);
  const rN = K().kid(n, "rotate"), a = normDeg(rN ? Number(rN[1]) : 0);
  if (a === 90 || a === 270) [w, h] = [h, w];
  else if (a !== 0 && a !== 180) {
    const c = Math.abs(angCos(a)), s = Math.abs(angSin(a));
    [w, h] = [kiRound(w * c + h * s), kiRound(w * s + h * c)];
  }
  return [x - idiv(w, 2), y - idiv(h, 2), w, h];
}
const mergeBox = (a: Box, b: Box): Box => {
  const x0 = Math.min(a[0], b[0]), y0 = Math.min(a[1], b[1]), x1 = Math.max(a[0] + a[2], b[0] + b[2]), y1 = Math.max(a[1] + a[3], b[1] + b[3]);
  return [x0, y0, x1 - x0, y1 - y0];
};
/** EDA_SHAPE::GetLineEndingsBoundingBox of a graphic SCH_LINE (makeLineEndingShape: a SEGMENT start → end at the
 *  line's pen; GetEndingTangents: the line's angle, + 180 degrees at the start; LINE_ENDING::GetShapes). */
function lineEndingsBox(n: SNode, a: [number, number], b: [number, number], lineWidth: number): Box | null {
  const ending = (key: string): { style: string; length: number; width: number; stroke: number } | null => {
    const e = K().kid(n, key); if (!e) return null;
    const style = String(e[1]); if (style === "none") return null;
    const l = K().kid(e, "length"), w = K().kid(e, "width"), st = K().kid(e, "stroke"), sw = st ? K().kid(st, "width") : null;
    return { style, length: l ? iu(l[1]) : 0, width: w ? iu(w[1]) : 0, stroke: sw ? iu(sw[1]) : 0 };
  };
  const s0 = ending("start_shape"), e0 = ending("end_shape");
  if (!s0 && !e0) return null;
  const lineAngle = angleOf(b[0] - a[0], b[1] - a[1]);
  let box: BOX2I | null = null;
  const merge = (e: ReturnType<typeof ending>, px: number, py: number, tangent: number): void => {
    if (!e) return;
    // LINE_ENDING::GetEffectiveSize: the length and width, each standing in for the other, else 5 x the line width
    const autoLen = kiRound(lineWidth * 5.0), autoWid = kiRound(lineWidth * 5.0);
    const sx = e.length > 0 ? e.length : e.width > 0 ? e.width : autoLen, sy = e.width > 0 ? e.width : e.length > 0 ? e.length : autoWid;
    let poly: [number, number][] = [];
    if (e.style === "arrow") { const hw = idiv(sy, 2); poly = [[0, 0], [-sx, hw], [-sx, -hw], [0, 0]]; }
    else if (e.style === "arrow_open") { const hw = idiv(sy, 2); poly = [[-sx, -hw], [0, 0], [-sx, hw]]; }
    else if (e.style === "circle") { const hx = idiv(sx, 2), hy = idiv(sy, 2); for (let i = 0; i <= 32; i++) { const ang = 2.0 * Math.PI * i / 32; poly.push([kiRound(hx * Math.cos(ang)), kiRound(hy * Math.sin(ang))]); } }
    else if (e.style === "square") { const hx = idiv(sx, 2), hy = idiv(sy, 2); poly = [[hx, hy], [hx, -hy], [-hx, -hy], [-hx, hy], [hx, hy]]; }
    if (!poly.length) return;
    poly = poly.map(([x, y]) => { const [rx, ry] = rotatePoint(x, y, -tangent); return [rx + px, ry + py]; });
    const eb = BOX2I.of(poly[0][0], poly[0][1], 0, 0);
    for (const [x, y] of poly) eb.mergePt(x, y);
    let stroke = e.stroke;
    if (e.style === "arrow_open" && stroke <= 0) stroke = lineWidth;
    eb.inflate(idiv(Math.max(0, stroke), 2));
    if (!box) box = eb; else box.merge(eb);
  };
  merge(s0, a[0], a[1], lineAngle + 180);
  merge(e0, b[0], b[1], lineAngle);
  if (!box) return null;
  return (box as BOX2I).normalize().arr;
}
