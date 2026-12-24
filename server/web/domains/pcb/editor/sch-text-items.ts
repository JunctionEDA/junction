// sch-text-items.ts — GetBoundingBox() and GetPenWidth() in integer IU, as EE_RTREE::insert takes them, for the
// schematic items that carry text and for symbols: SCH_TEXT, SCH_LABEL, SCH_GLOBALLABEL, SCH_HIERLABEL,
// SCH_DIRECTIVE_LABEL (eeschema/sch_label.cpp, sch_text.cpp) with their SCH_FIELDs (sch_field.cpp), SCH_TEXTBOX and
// SCH_TABLE (sch_textbox.cpp, sch_table.cpp), SCH_SHEET with its fields and SCH_SHEET_PINs (sch_sheet.cpp,
// sch_sheet_pin.cpp), and SCH_SYMBOL (sch_symbol.cpp doGetBoundingBox: LIB_SYMBOL::GetBodyBoundingBox with the pins'
// PIN_LAYOUT_CACHE::GetPinBoundingBox( false, false, false ), transformed, then the visible fields).  The item state
// is what SCH_IO_KICAD_SEXPR_PARSER leaves (parseEDA_TEXT, parseSchText, parseSchField, parseSchematicSymbol,
// parseSchSheetPin, the library parser's parseXY( true )), and the text boxes are sch-text-box.ts' integer
// EDA_TEXT::GetTextBox.
import { BOX2I, effectiveTextPenWidth, getTextBox, idiv, kiRound, normDeg, rotateAbout, rotatePoint, type EdaText, type HJust, type VJust } from "./sch-text-box";
import { libShapeBox, type ShapeCtx } from "./sch-shape-box";

const K = (): KiCadCanvasApi => (globalThis as unknown as { KiCadCanvas: KiCadCanvasApi }).KiCadCanvas;
const iu = (mm: unknown): number => kiRound(Number(mm) * 1e4);
const milsToIU = (mils: number): number => mils * 254;
const isList = (v: unknown): v is SNode => Array.isArray(v);
/** canvas/sheet.ts expandTextVars, canvas/text.ts unescapeText, canvas/geom-sch.ts symbolResolver */
interface CanvasText {
  expandTextVars(text: string, resolve: (tok: string) => unknown, depth?: number, opts?: { finalize?: boolean }): string;
  unescapeText(s: string): string;
  symbolResolver(d: KDoc, i: KItem, p?: string | null): { fullRef: string; unit: number; resolve(t: string, d: number): unknown };
}
const KT = (): CanvasText => K() as unknown as CanvasText;

/** The project's Schematic Setup values the boxes read (SCHEMATIC_SETTINGS). */
export interface TextSettings {
  defaultLineWidth: number;
  /** m_TextOffsetRatio (text_offset_ratio) */
  textOffsetRatio: number;
  /** m_LabelSizeRatio (label_size_ratio) */
  labelSizeRatio: number;
  /** m_IntersheetRefsPrefix / Suffix */
  intersheetPrefix: string; intersheetSuffix: string;
  /** m_MaxError */
  maxError: number;
}
export interface ItemCtx {
  s: TextSettings;
  /** the file's version (the parser's m_requiredVersion) */
  version: number;
  doc?: KDoc | null;
  /** The state the item is in when the tree takes its box:
   *  "parse": Append while the file is read (the symbol not linked yet: LIB_SYMBOL::GetDummy; CurrentSheet() still
   *           empty, so the fields show their own text);
   *  "linked": the parser's UpdateLocalLibSymbolLinks (the screen's library copy; CurrentSheet() still empty);
   *  "open": OpenProjectFiles' UpdateLocalLibSymbolLinks (CurrentSheet() the root: `path`, the body unit the file's);
   *  "final": UpdateAllScreenReferences on the displayed sheet `path` (the reference and unit of that instance). */
  stage: "parse" | "linked" | "open" | "final";
  /** CurrentSheet()'s path ("/<root uuid>/…") for the "open" and "final" stages */
  path?: string | null;
  /** the symbol's m_part when it is not the screen's copy under its library name (a relink); null: no m_part */
  lib?: SNode | null;
}

// ---------------------------------------------------------------- parseEDA_TEXT
const yes = (n: SNode | null | undefined, key: string): boolean => {
  if (!n) return false;
  for (const c of n) { if (c === key) return true; if (isList(c) && c[0] === key) return c.length < 2 || String(c[1]) !== "no"; }
  return false;
};
/** FONT::IsStroke( name ): "KiCad Font" (or "Default Font") is the stroke font */
export const isStrokeFace = (face: string | null): boolean => !face || face === "KiCad Font" || face === "Default Font";
export interface ReadText extends EdaText { face: string | null }
/**
 * parseEDA_TEXT: (effects (font (face …) (size H W) (thickness T) bold italic (line_spacing L)) (justify …) (hide))
 * on a text whose constructor left `h` / `v` (the file format default {center, center} is set before the effects
 * are read), SetTextSize clamped to [TEXT_MIN_SIZE_MM, TEXT_MAX_SIZE_MM] unless `enforce` is off, and below version
 * 20260826 MigrateLegacyBoldStrokeWidth.
 */
export function readText(n: SNode, shown: string, posX: number, posY: number, angle: number, o: { h: HJust; v: VJust; multiline: boolean; version: number; enforce?: boolean }): ReadText {
  const e = K().kid(n, "effects"), f = e ? K().kid(e, "font") : null;
  let sizeX = milsToIU(50), sizeY = milsToIU(50), thickness = 0, lineSpacing = 1, face: string | null = null;
  let h = o.h, v = o.v;
  let bold = false, italic = false, visible = true;
  if (e) {
    h = 0; v = 0;
    if (f) {
      const sz = K().kid(f, "size");
      if (sz) {
        sizeY = iu(sz[1]); sizeX = iu(sz[2]);
        if (o.enforce !== false) { sizeX = Math.min(2500000, Math.max(10, sizeX)); sizeY = Math.min(2500000, Math.max(10, sizeY)); }
      }
      const th = K().kid(f, "thickness"); if (th) thickness = iu(th[1]);
      const ls = K().kid(f, "line_spacing"); if (ls) lineSpacing = Number(ls[1]);
      const fc = K().kid(f, "face"); if (fc) face = String(fc[1]);
      bold = yes(f, "bold"); italic = yes(f, "italic");
    }
    const j = K().kid(e, "justify");
    if (j) for (const t of j.slice(1)) { if (t === "left") h = -1; else if (t === "right") h = 1; else if (t === "top") v = -1; else if (t === "bottom") v = 1; }
    if (yes(e, "hide")) visible = false;
  }
  if (o.version < 20260826 && bold && thickness > 1 && isStrokeFace(face)) thickness = Math.max(2, kiRound(thickness / 1.6));
  return { shown, posX, posY, sizeX, sizeY, thickness, bold, italic, mirrored: false, h, v, angle, lineSpacing, multiline: o.multiline, visible, face };
}

// ---------------------------------------------------------------- TRANSFORM (libs/kimath transform.cpp)
export type Tf = [number, number, number, number];   // x1, y1, x2, y2: ( x1 x + y1 y, x2 x + y2 y )
export const tfPt = (t: Tf, x: number, y: number): [number, number] => [t[0] * x + t[1] * y + 0, t[2] * x + t[3] * y + 0];
export function tfInverse(t: Tf): Tf { const det = t[0] * t[3] - t[2] * t[1]; return [idiv(t[3], det), idiv(-t[1], det), idiv(-t[2], det), idiv(t[0], det)]; }
/** TRANSFORM::TransformCoordinate( BOX2I ): origin and end transformed (not normalised) */
export function tfBox(t: Tf, b: BOX2I): BOX2I { const [x0, y0] = tfPt(t, b.x, b.y), [x1, y1] = tfPt(t, b.endX, b.endY); return new BOX2I().setOrigin(x0, y0).setEnd(x1, y1); }
/** parseSchematicSymbol: (at x y a) picks the rotation, then (mirror x|y) is SetOrientation( SYM_MIRROR_* ) on it */
export function symbolTf(n: SNode): Tf {
  const at = K().kid(n, "at") || [];
  const a = Math.trunc(Number(at[3] ?? 0));
  let t: Tf = a === 90 ? [0, 1, -1, 0] : a === 180 ? [-1, 0, 0, -1] : a === 270 ? [0, -1, 1, 0] : [1, 0, 0, 1];
  const m = K().kid(n, "mirror");
  const compose = (tmp: Tf): void => { t = [t[0] * tmp[0] + t[2] * tmp[1], t[1] * tmp[0] + t[3] * tmp[1], t[0] * tmp[2] + t[2] * tmp[3], t[1] * tmp[2] + t[3] * tmp[3]]; };
  if (m) { const ax = String(m[1]); if (ax === "x") compose([1, 0, 0, -1]); else if (ax === "y") compose([-1, 0, 0, 1]); }
  return t;
}

// ---------------------------------------------------------------- SCH_FIELD
/** SCH_FIELD::GetBoundingBox: the text box turned about the text position, mapped by the parent symbol's transform
 *  about the parent's position. */
export function fieldBox(t: EdaText, parentX: number, parentY: number, tf: Tf = [1, 0, 0, 1]): BOX2I {
  const bbox = getTextBox(t);
  const px = t.posX - parentX, py = t.posY - parentY;
  let [bx, by] = [bbox.x - parentX, bbox.y - parentY], [ex, ey] = [bbox.endX - parentX, bbox.endY - parentY];
  [bx, by] = rotateAbout(bx, by, px, py, t.angle);
  [ex, ey] = rotateAbout(ex, ey, px, py, t.angle);
  const [ox, oy] = tfPt(tf, bx, by), [qx, qy] = tfPt(tf, ex, ey);
  const out = new BOX2I().setOrigin(ox, oy).setEnd(qx, qy);
  out.offset(parentX, parentY);
  return out.normalize();
}
/** A (property …) of the file: its text position as SCH_FIELD::SetPosition stores it (for a symbol's field, the
 *  file position taken back through the inverse transform about the symbol), angle and effects. */
export function readField(p: SNode, shown: string, ctx: ItemCtx, parent?: { x: number; y: number; tf: Tf }): ReadText {
  const at = K().kid(p, "at") || [];
  let x = iu(at[1] ?? 0), y = iu(at[2] ?? 0);
  if (parent) { const [rx, ry] = tfPt(tfInverse(parent.tf), x - parent.x, y - parent.y); x = rx + parent.x; y = ry + parent.y; }
  const t = readText(p, shown, x, y, Number(at[3] ?? 0), { h: 0, v: 0, multiline: true, version: ctx.version });
  // (hide yes) at the property level (SCH_FIELD::SetVisible( !parseBool() ))
  for (const c of p) if (isList(c) && c[0] === "hide" && String(c[1]) !== "no") t.visible = false;
  return t;
}
const unescape = (s: string): string => KT().unescapeText(s);
/** GetShownText( FOR_CANVAS ): "Name: " ahead of the text when (show_name) */
const withName = (p: SNode, text: string): string => (yes(p, "show_name") ? String(p[1]) + ": " + text : text);

// ---------------------------------------------------------------- SCH_TEXT and labels
const keepUpright = (a: number): number => { const d = normDeg(a); return d <= 45 || d >= 315 || (d > 135 && d <= 225) ? 0 : 90; };
type Spin = 0 | 1 | 2 | 3;   // SPIN_STYLE::LEFT, UP, RIGHT, BOTTOM
/** SCH_LABEL_BASE::GetSpinStyle */
const spinOf = (t: EdaText): Spin => (t.angle === 90 ? (t.h === 1 ? 3 : 1) : t.h === 1 ? 0 : 2);
const LABEL_SHAPES: Record<string, string> = { input: "in", output: "out", bidirectional: "bidi", tri_state: "tri", passive: "unspec", dot: "dot", round: "round", diamond: "diamond", rectangle: "rect" };

/** The label's text as parseSchText leaves it: KeepUpright angle, SetSpinStyle's justification (H from the spin,
 *  V bottom, or centre for global and hierarchical labels), then the effects. */
function readLabelText(n: SNode, kind: string, shown: string, ctx: ItemCtx): ReadText {
  const at = K().kid(n, "at") || [];
  const angle = keepUpright(Number(at[3] ?? 0));
  const centreV = kind === "global_label" || kind === "hierarchical_label";
  // SetSpinStyle( 0 → RIGHT, 90 → UP ): LEFT justified, V bottom (centre for global / hierarchical labels)
  return readText(n, shown, iu(at[1] ?? 0), iu(at[2] ?? 0), angle, { h: -1, v: centreV ? 0 : 1, multiline: kind === "text", version: ctx.version });
}
const textOffset = (t: EdaText, s: TextSettings): number => kiRound(s.textOffsetRatio * t.sizeY);   // SCH_TEXT::GetTextOffset
const labelBoxExpansion = (t: EdaText, s: TextSettings): number => kiRound(s.labelSizeRatio * t.sizeY);

/** SCH_TEXT::GetBoundingBox */
function schTextBox(t: EdaText): BOX2I {
  const bbox = getTextBox(t);
  if (normDeg(t.angle) !== 0) {
    const [ox, oy] = rotateAbout(bbox.x, bbox.y, t.posX, t.posY, t.angle), [ex, ey] = rotateAbout(bbox.endX, bbox.endY, t.posX, t.posY, t.angle);
    bbox.setOrigin(ox, oy); bbox.setEnd(ex, ey);
  }
  return bbox.normalize();
}

/** The label body (GetBodyBoundingBox) of each kind. */
function labelBody(kind: string, n: SNode, t: EdaText, ctx: ItemCtx): BOX2I {
  const s = ctx.s, pen = effectiveTextPenWidth(t), spin = spinOf(t);
  if (kind === "label") {
    // SCH_LABEL::GetBodyBoundingBox
    const rect = getTextBox(t);
    rect.offset(0, -textOffset(t, s));
    rect.inflate(pen);
    if (normDeg(t.angle) !== 0) {
      const [ox, oy] = rotateAbout(rect.x, rect.y, t.posX, t.posY, t.angle), [ex, ey] = rotateAbout(rect.endX, rect.endY, t.posX, t.posY, t.angle);
      rect.setOrigin(ox, oy); rect.setEnd(ex, ey); rect.normalize();
    }
    return rect.mergePt(t.posX, t.posY);
  }
  if (kind === "hierarchical_label" || kind === "sheet_pin") {
    // SCH_HIERLABEL::GetBodyBoundingBox
    const margin = textOffset(t, s);
    let x = t.posX, y = t.posY;
    const height = t.sizeY + pen + margin;
    const length = getTextBox(t).w + height;
    let dx: number, dy: number;
    const dang = milsToIU(12);   // DANGLING_SYMBOL_SIZE
    if (spin === 1) { dx = height; dy = -length; x -= idiv(height, 2); y += dang; }
    else if (spin === 2) { dx = length; dy = height; x -= dang; y -= idiv(height, 2); }
    else if (spin === 3) { dx = height; dy = length; x -= idiv(height, 2); y -= dang; }
    else { dx = -length; dy = height; x += dang; y -= idiv(height, 2); }
    return BOX2I.of(x, y, dx, dy).normalize();
  }
  // SCH_LABEL_BASE::GetBodyBoundingBox over CreateGraphicShape
  const pts = kind === "global_label" ? globalShape(n, t, ctx, spin) : directiveShape(n, t, spin);
  const box = new BOX2I();
  for (const [px, py] of pts) box.mergePt(px, py);
  box.inflate(idiv(pen, 2));
  return box.normalize();
}
const spinRotate = (x: number, y: number, spin: Spin): [number, number] =>
  spin === 1 ? rotatePoint(x, y, -90) : spin === 2 ? rotatePoint(x, y, 180) : spin === 3 ? rotatePoint(x, y, 90) : [x, y];
/** SCH_GLOBALLABEL::CreateGraphicShape */
function globalShape(n: SNode, t: EdaText, ctx: ItemCtx, spin: Spin): [number, number][] {
  const margin = labelBoxExpansion(t, ctx.s);
  const halfSize = idiv(t.sizeY, 2) + margin;
  const linewidth = effectiveTextPenWidth(t);   // SCH_TEXT::GetPenWidth
  const symbLen = getTextBox(t).w + 2 * margin;
  const x = symbLen + linewidth + 3, y = halfSize + linewidth + 3;
  const pts: [number, number][] = [[0, 0], [0, -y], [-x, -y], [-x, 0], [-x, y], [0, y]];
  let xOffset = 0;
  const shape = LABEL_SHAPES[String((K().kid(n, "shape") || [])[1])] || "unspec";
  if (shape === "in") { xOffset = -halfSize; pts[0][0] += halfSize; }
  else if (shape === "out") pts[3][0] -= halfSize;
  else if (shape === "bidi" || shape === "tri") { xOffset = -halfSize; pts[0][0] += halfSize; pts[3][0] -= halfSize; }
  const out = pts.map(([px, py]): [number, number] => { const [rx, ry] = spinRotate(px + xOffset, py, spin); return [rx + t.posX, ry + t.posY]; });
  out.push(out[0]);
  return out;
}
/** SCH_DIRECTIVE_LABEL::CreateGraphicShape (m_pinLength from (length …), else 100 mils; m_symbolSize 20 mils) */
function directiveShape(n: SNode, t: EdaText, spin: Spin): [number, number][] {
  const lenN = K().kid(n, "length");
  const pinLength = lenN ? iu(lenN[1]) : milsToIU(100), sym0 = milsToIU(20);
  let symbolSize = sym0;
  const shape = LABEL_SHAPES[String((K().kid(n, "shape") || [])[1])] || "round";
  let pts: [number, number][] = [];
  if (shape === "dot" || shape === "round") {
    if (shape === "dot") symbolSize = kiRound(symbolSize * 0.7);
    pts = [[0, 0], [0, pinLength - symbolSize], [0, pinLength], [-sym0, pinLength], [0, pinLength], [sym0, pinLength + symbolSize]];
  } else if (shape === "diamond") {
    pts = [[0, 0], [0, pinLength - symbolSize], [-2 * sym0, pinLength], [0, pinLength + symbolSize], [2 * sym0, pinLength], [0, pinLength - symbolSize], [0, 0]];
  } else if (shape === "rect") {
    symbolSize = kiRound(symbolSize * 0.8);
    pts = [[0, 0], [0, pinLength - symbolSize], [-2 * symbolSize, pinLength - symbolSize], [-2 * symbolSize, pinLength + symbolSize], [2 * symbolSize, pinLength + symbolSize], [2 * symbolSize, pinLength - symbolSize], [0, pinLength - symbolSize], [0, 0]];
  }
  return pts.map(([px, py]): [number, number] => { const [rx, ry] = spinRotate(px, py, spin); return [rx + t.posX, ry + t.posY]; });
}
/** SCH_LABEL_BASE::GetSchematicTextOffset (local labels) / SCH_GLOBALLABEL's */
function labelTextOffset(kind: string, n: SNode, t: EdaText, ctx: ItemCtx): [number, number] {
  const spin = spinOf(t);
  if (kind === "global_label") {
    let horiz = labelBoxExpansion(t, ctx.s);
    const vert = Math.trunc(t.sizeY * 0.0715);
    const shape = LABEL_SHAPES[String((K().kid(n, "shape") || [])[1])] || "unspec";
    if (shape === "in" || shape === "bidi" || shape === "tri") horiz += idiv(t.sizeY * 3, 4);
    return spin === 1 ? [vert, -horiz] : spin === 2 ? [horiz, vert] : spin === 3 ? [vert, horiz] : [-horiz, vert];
  }
  const dist = textOffset(t, ctx.s) + effectiveTextPenWidth(t);
  return spin === 1 || spin === 3 ? [-dist, 0] : [0, -dist];
}
const INTERSHEET = /^Intersheet ?refs$/i;

/** What a label's text or field shows (SCH_LABEL_BASE::GetShownText), from the unescaped text. */
function labelShown(it: KItem, text: string, ctx: ItemCtx): string {
  return K().labelShownText(it, unescape(text), ctx.doc || null);
}

/** SCH_TEXT, SCH_LABEL, SCH_GLOBALLABEL, SCH_HIERLABEL and SCH_DIRECTIVE_LABEL: GetBoundingBox and GetPenWidth. */
export function textItemKey(it: KItem, ctx: ItemCtx): { box: BOX2I; pen: number } {
  const n = it.node, kind = it.kind === "netclass_flag" ? "directive_label" : it.kind;
  const raw = String(n[1] ?? "");
  if (kind === "text") {
    const t = readLabelText(n, kind, K().expandDocVars(ctx.doc || null, unescape(raw)), ctx);
    // "Hidden schematic text is no longer supported": SetVisible( true ) after the effects
    return { box: schTextBox(t), pen: effectiveTextPenWidth(t) };
  }
  const t = readLabelText(n, kind, labelShown(it, raw, ctx), ctx);
  const box = labelBody(kind, n, t, ctx);
  for (const p of K().kids(n, "property")) {
    const name = String(p[1]), value = String(p[2] ?? "");
    // the global label's Intersheetrefs field while the file is read: ${INTERSHEET_REFS} through an empty page map
    // (SCH_GLOBALLABEL::ResolveTextVar: "?" between the prefix and the suffix)
    let shown: string;
    if (kind === "global_label" && INTERSHEET.test(name)) shown = withName(p, unescape(value).replace(/\$\{INTERSHEET_REFS\}/g, ctx.s.intersheetPrefix + "?" + ctx.s.intersheetSuffix));
    else shown = withName(p, labelShown(it, value, ctx));
    const f = readField(p, shown, ctx);
    if (!f.visible || value === "") continue;
    const fb = fieldBox(f, t.posX, t.posY);
    if (kind === "label" || kind === "global_label") { const [ox, oy] = labelTextOffset(kind, n, t, ctx); fb.offset(ox, oy); }
    box.merge(fb);
  }
  box.normalize();
  // SCH_DIRECTIVE_LABEL::GetPenWidth: the effective text pen with the default line width as its default
  const pen = kind === "directive_label" ? effectiveTextPenWidth(t, ctx.s.defaultLineWidth) : effectiveTextPenWidth(t);
  return { box, pen };
}

// ---------------------------------------------------------------- SCH_SHEET
/** SCH_SHEET::GetBoundingBox (body grown by half the pen, the visible fields, every pin's SCH_HIERLABEL box) and
 *  GetPenWidth (the border width, else the default line width). */
export function sheetKey(it: KItem, ctx: ItemCtx): { box: BOX2I; pen: number } {
  const n = it.node;
  const at = K().kid(n, "at") || [], sz = K().kid(n, "size") || [];
  const x = iu(at[1] ?? 0), y = iu(at[2] ?? 0), w = iu(sz[1] ?? 0), h = iu(sz[2] ?? 0);
  // parseSheet: SetBorderWidth( stroke.GetWidth() ) of a (stroke …) read into STROKE_PARAMS( 6 mils ); else the ctor's 0
  const st = K().kid(n, "stroke"), sw = st ? K().kid(st, "width") : null, border = st ? (sw ? iu(sw[1]) : milsToIU(6)) : 0;
  const pen = border > 0 ? border : ctx.s.defaultLineWidth;
  const box = BOX2I.of(x, y, w, h);
  box.setEnd(Math.max(w, 0) + x, h + y);
  box.inflate(idiv(pen, 2));
  for (const p of K().kids(n, "property")) {
    const name = String(p[1]);
    let shown = withName(p, unescape(String(p[2] ?? "")));
    if (shown.includes("${") || shown.includes("@{")) {
      // SCH_SHEET::ResolveTextVar: the sheet's own fields, then the schematic's variables
      shown = KT().expandTextVars(shown, (tok: string) => { const up = tok.toUpperCase(); for (const q of K().kids(n, "property")) if (q !== p && String(q[1]).toUpperCase() === up) return String(q[2]); return null; }, 0, { finalize: false });
      shown = K().expandDocVars(ctx.doc || null, shown);
    }
    void name;
    const f = readField(p, shown, ctx);
    if (f.visible) box.merge(fieldBox(f, x, y));
  }
  for (const pin of K().kids(n, "pin")) {
    const pat = K().kid(pin, "at") || [];
    let px = iu(pat[1] ?? 0), py = iu(pat[2] ?? 0);
    const side = Number(pat[3] ?? 0);
    // SCH_SHEET_PIN::SetSide: the text snapped to the sheet's edge and SetSpinStyle (V centre, as SCH_HIERLABEL)
    let angle = 0, hj: HJust = -1;
    if (side === 0) { px = x + w; angle = 0; hj = 1; }          // RIGHT side: SPIN_STYLE::LEFT
    else if (side === 90) { py = y; angle = 90; hj = 1; }       // TOP: BOTTOM
    else if (side === 180) { px = x; angle = 0; hj = -1; }      // LEFT: RIGHT
    else if (side === 270) { py = y + h; angle = 90; hj = -1; } // BOTTOM: UP
    const t = readText(pin, K().expandDocVars(ctx.doc || null, unescape(String(pin[1] ?? ""))), px, py, angle, { h: hj, v: 0, multiline: false, version: ctx.version });
    box.merge(labelBody("sheet_pin", pin, t, ctx).normalize());
  }
  return { box, pen };
}

// ---------------------------------------------------------------- SCH_TEXTBOX and SCH_TABLE
/** SCH_SHAPE::GetBoundingBox of a text box or table cell (its rectangle, start and end or at + size, grown by
 *  half the stroke) and GetPenWidth (the stroke; parseSchTextBoxContent SetStroke only on a (stroke …), else the
 *  SCH_TEXTBOX / SCH_TABLECELL constructor's aLineWidth = 0). */
export function textBoxKey(n: SNode): { box: BOX2I; pen: number } {
  const at = K().kid(n, "at"), sz = K().kid(n, "size"), st = K().kid(n, "start"), en = K().kid(n, "end");
  let x0 = 0, y0 = 0, x1 = 0, y1 = 0;
  if (st) { x0 = iu(st[1]); y0 = iu(st[2]); }
  if (at) { x0 = iu(at[1]); y0 = iu(at[2]); }
  if (en) { x1 = iu(en[1]); y1 = iu(en[2]); } else if (sz) { x1 = x0 + iu(sz[1]); y1 = y0 + iu(sz[2]); }
  const stroke = K().kid(n, "stroke"), swN = stroke ? K().kid(stroke, "width") : null;
  const width = stroke ? (swN ? iu(swN[1]) : milsToIU(6)) : 0;
  const box = new BOX2I();
  for (const [px, py] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) box.mergePt(px, py);
  box.inflate(idiv(Math.max(0, width), 2));
  return { box: box.normalize(), pen: width };
}
/** SCH_TABLE::GetBoundingBox: the first and the last cell's boxes merged; GetPenWidth SCH_ITEM's 0. */
export function tableKey(n: SNode): { box: BOX2I; pen: number } | null {
  const cells = K().kids(K().kid(n, "cells") || [], "table_cell");
  if (!cells.length) return null;
  const box = textBoxKey(cells[0]).box;
  box.merge(textBoxKey(cells[cells.length - 1]).box);
  return { box, pen: 0 };
}

// ---------------------------------------------------------------- SCH_SYMBOL
/** LIB_SYMBOL::GetDummy: a 400 mil square about the origin and "??" 150 mils high */
function dummyBody(ctx: ItemCtx): BOX2I {
  const b = new BOX2I();
  for (const [px, py] of [[-milsToIU(200), milsToIU(200)], [milsToIU(200), milsToIU(200)], [milsToIU(200), -milsToIU(200)], [-milsToIU(200), -milsToIU(200)]]) b.mergePt(px, py);
  b.normalize();
  const t: EdaText = { shown: "??", posX: 0, posY: 0, sizeX: milsToIU(150), sizeY: milsToIU(150), thickness: 0, bold: false, italic: false, mirrored: false, h: 0, v: 0, angle: 0, lineSpacing: 1, multiline: true, visible: true };
  void ctx;
  return b.merge(schTextBox(t));
}
const PIN_SHAPES: Record<string, string> = { line: "line", inverted: "inv", clock: "clk", inverted_clock: "invclk", input_low: "inlow", clock_low: "clklow", output_low: "outlow", edge_clock_high: "falling", non_logic: "nonlogic" };
/** PIN_LAYOUT_CACHE::GetPinBoundingBox( false, false, false ) of a library pin (no SCHEMATIC behind the library
 *  symbol, so the decoration sizes come from the pin's text sizes; m_isDangling stays true). */
function pinBox(g: SNode): BOX2I {
  const at = K().kid(g, "at") || [];
  const px = iu(at[1] ?? 0), py = -iu(at[2] ?? 0), orient = Math.trunc(Number(at[3] ?? 0));
  const lenN = K().kid(g, "length"), len = lenN ? iu(lenN[1]) : milsToIU(100);
  const textH = (key: string): number => { const t = K().kid(g, key), e = t ? K().kid(t, "effects") : null, f = e ? K().kid(e, "font") : null, s = f ? K().kid(f, "size") : null; return s ? iu(s[1]) : milsToIU(50); };
  const numSize = textH("number"), nameSize = textH("name");
  const decoSize = idiv(numSize, 2), intDecoSize = nameSize !== 0 ? idiv(nameSize, 2) : idiv(numSize, 2);
  const bbox = BOX2I.byCorners(0, 0, len, 0);
  const shape = PIN_SHAPES[String(g[2] ?? "line")] || "line";
  const invert = (): BOX2I => BOX2I.byCenter(-decoSize, 0, decoSize * 2, decoSize * 2);
  const low = (): BOX2I => BOX2I.byCorners(-decoSize * 2, -decoSize * 2, 0, 0);
  const clock = (): BOX2I => BOX2I.byCorners(0, -intDecoSize, intDecoSize, intDecoSize);
  let deco: BOX2I | null = null;
  if (shape === "inv") deco = invert();
  else if (shape === "clk") deco = clock();
  else if (shape === "invclk") deco = invert().merge(clock());
  else if (shape === "inlow") deco = low();
  else if (shape === "falling" || shape === "clklow") deco = low().merge(clock());
  else if (shape === "nonlogic") deco = BOX2I.byCenter(0, 0, decoSize * 2, decoSize * 2);
  if (deco) { deco.offset(len, 0); deco.inflate(0); bbox.merge(deco); }
  // transformBoxForPin with DefaultTransform (identity): PinDrawOrient is the pin's own orientation
  let b = bbox;
  if (orient === 90) {   // PIN_UP
    const [ax, ay] = rotatePoint(b.left, b.top, 90), [cx, cy] = rotatePoint(b.right, b.bottom, 90);
    b = BOX2I.byCorners(ax, ay, cx, cy);
  } else if (orient === 270) {   // PIN_DOWN
    const [ax, ay] = rotatePoint(b.left, b.top, -90), [cx, cy] = rotatePoint(b.right, b.bottom, -90);
    b = BOX2I.byCorners(-ax, ay, -cx, cy);
  } else if (orient === 180) b.offset(-b.centreX * 2, 0);   // PIN_LEFT
  b.offset(px, py);
  // IsDangling(): the dangling indicator, TARGET_PIN_RADIUS (15 mils) about the pin position
  const r = milsToIU(15);
  b.merge(BOX2I.byCenter(px, py, r * 2, r * 2));
  b.normalize();
  b.inflate(0 + 1);   // ( GetPenWidth() / 2 ) + 1, a pin's pen being 0
  return b;
}
const hidden = (g: SNode): boolean => { for (const c of g) { if (c === "hide") return true; if (isList(c) && c[0] === "hide") return String(c[1]) !== "no"; } return false; };
/** LIB_SYMBOL::GetBodyBoundingBox( unit, bodyStyle, true, false ): every drawing of the unit and body style (0 for
 *  all), private ones and fields left out, pins by their box when visible. */
export function libBodyBox(lib: SNode, unit: number, bodyStyle: number, ctx: ItemCtx): BOX2I {
  const bbox = new BOX2I();
  const sctx: ShapeCtx = { maxError: ctx.s.maxError, version: ctx.version, lib: true };
  for (const sub of K().kids(lib, "symbol")) {
    const m = String(sub[1]).match(/_(\d+)_(\d+)$/);
    const u = m ? +m[1] : 0, st = m ? +m[2] : 0;
    if (u > 0 && unit > 0 && unit !== u) continue;
    if (st > 0 && bodyStyle > 0 && bodyStyle !== st) continue;
    for (let j = 2; j < sub.length; j++) {
      const g = sub[j]; if (!isList(g)) continue;
      const k = String(g[0]);
      if (yes(g, "private")) continue;
      if (k === "pin") { if (!hidden(g)) bbox.merge(pinBox(g)); continue; }
      if (k === "text") {
        // parseSymbolText: a hidden text is read as a field (left out); the angle is in tenths of a degree
        const at = K().kid(g, "at") || [];
        const t = readText(g, unescape(String(g[1] ?? "")), iu(at[1] ?? 0), -iu(at[2] ?? 0), Number(at[3] ?? 0) / 10, { h: 0, v: 0, multiline: true, version: ctx.version });
        if (!t.visible) continue;
        bbox.merge(schTextBox(t));
        continue;
      }
      if (k === "text_box") {
        const at = K().kid(g, "at"), sz = K().kid(g, "size"), s0 = K().kid(g, "start"), e0 = K().kid(g, "end");
        let x0 = 0, y0 = 0, x1 = 0, y1 = 0;
        if (s0) { x0 = iu(s0[1]); y0 = -iu(s0[2]); }
        if (at) { x0 = iu(at[1]); y0 = -iu(at[2]); }
        if (e0) { x1 = iu(e0[1]); y1 = -iu(e0[2]); } else if (sz) { x1 = x0 + iu(sz[1]); y1 = y0 - iu(sz[2]); }
        const stroke = K().kid(g, "stroke"), swN = stroke ? K().kid(stroke, "width") : null, width = stroke ? (swN ? iu(swN[1]) : milsToIU(6)) : 0;
        const b = new BOX2I(); for (const [px, py] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]) b.mergePt(px, py);
        b.inflate(idiv(Math.max(0, width), 2)); bbox.merge(b.normalize());
        continue;
      }
      const sb = libShapeBox(g, sctx);
      if (sb) bbox.merge(sb);
    }
  }
  return bbox;
}
/** SCH_SYMBOL::GetBoundingBox = doGetBoundingBox( true, true ) and its pen (SCH_ITEM's 0). */
export function symbolKey(it: KItem, ctx: ItemCtx): { box: BOX2I; pen: number } {
  const n = it.node, doc = ctx.doc || null;
  const at = K().kid(n, "at") || [], x = iu(at[1] ?? 0), y = iu(at[2] ?? 0), tf = symbolTf(n);
  const libName = String((K().kid(n, "lib_name") || K().kid(n, "lib_id") || [])[1] ?? "");
  // SCH_SCREEN::UpdateLocalLibSymbolLinks: m_libSymbols[ GetSchSymbolLibraryName() ], else no library symbol
  const lib = ctx.stage === "parse" ? null : ctx.lib !== undefined ? ctx.lib : doc ? K().resolveLib(doc, libName) : null;
  // SCH_SYMBOL::refFor( CurrentSheet() ): the instance on that path, else the Reference field's own text (no unit)
  const path = ctx.stage === "open" || ctx.stage === "final" ? ctx.path || null : null;
  const inst = path ? K().symbolInstance(n, path) : null;
  const R = doc && inst ? KT().symbolResolver(doc, it, path) : null;
  const unitN = K().kid(n, "unit"), fileUnit = unitN ? Math.trunc(Number(unitN[1])) : 1;
  // SCH_SHEET_PATH::UpdateAllScreenReferences: SetUnit( GetUnitSelection( path ) )
  const unit = ctx.stage === "final" && inst && inst.unit !== null ? inst.unit : fileUnit;
  const styleN = K().kid(n, "body_style") || K().kid(n, "convert"), bodyStyle = styleN ? Math.trunc(Number(styleN[1])) : 1;
  let body = lib ? libBodyBox(lib, unit, bodyStyle, ctx) : dummyBody(ctx);
  body = tfBox(tf, body).normalize();
  body.offset(x, y);
  const V = doc && path ? KT().symbolResolver(doc, it, path) : null;
  for (const p of K().kids(n, "property")) {
    const name = String(p[1]);
    let text = unescape(String(p[2] ?? ""));
    if (R && name === "Reference") text = R.fullRef;   // SCH_FIELD::getUnescapedText: GetRef( path, true )
    text = withName(p, text);
    if (V && (text.includes("${") || text.includes("@{"))) text = KT().expandTextVars(text, (tok: string) => V.resolve(tok, 0));
    const f = readField(p, text, ctx, { x, y, tf });
    if (f.visible) body.merge(fieldBox(f, x, y, tf));
  }
  return { box: body, pen: 0 };
}
