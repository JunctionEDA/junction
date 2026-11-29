// sch-text-box.ts — EDA_TEXT::GetTextBox in integer IU for the stroke font, as KiCad computes it: KIFONT::FONT::
// StringBoundaryLimits over drawMarkup (MARKUP::MARKUP_PARSER's parse tree) and STROKE_FONT::GetTextAsGlyphs' cursor
// arithmetic on the Newstroke glyph widths (STROKE_FONT::loadNewStrokeFont / buildGlyphBoundingBox), with BOX2I,
// KiROUND and RotatePoint (libs/kimath) ported exactly.  Every value is an integer where the C++ has an int and a
// double where it has a double, so the boxes match to the IU (checked against g++ builds of this repo's kimath,
// newstroke_font.cpp and the PEGTL markup grammar: rescue-bbox2.test.js).
import { NEWSTROKE_BEARING_COUNTS, NEWSTROKE_BEARING_RUNS, NEWSTROKE_GLYPH_COUNT } from "./newstroke-bearings";

/** KiROUND: std::llround, half away from zero. */
/** KiROUND( double ) -> int (libs/kimath/include/math/util.h): llround, saturated at the int range, NaN 0 */
export const kiRound = (v: number): number => {
  if (v !== v) return 0;
  if (v >= 2147483647 + 0.5) return 2147483647;
  if (v - -2147483648 <= -0.5) return -2147483648;
  return v < 0 ? -Math.round(-v) : Math.round(v);
};
/** int arithmetic on VECTOR2I (two's complement wrap, as g++ compiles it) */
export const i32 = (v: number): number => v | 0;
/** int( double ): the implicit conversion of a double to int, toward zero. */
export const toInt = (v: number): number => Math.trunc(v);
/** C++ int division (a / b, toward zero). */
export const idiv = (a: number, b: number): number => Math.trunc(a / b);

// ---------------------------------------------------------------- BOX2I (libs/kimath/include/math/box2.h)
const INT_MAX = 2147483647, INT_MIN = -2147483648;
const clampInt = (v: number): number => Math.min(INT_MAX, Math.max(INT_MIN, v));
export class BOX2I {
  x = 0; y = 0; w = 0; h = 0; init = false;
  /** BOX2( pos, size ) */
  static of(x: number, y: number, w = 0, h = 0): BOX2I { const b = new BOX2I(); b.x = x; b.y = y; b.w = w; b.h = h; b.init = true; return b; }
  /** BOX2::ByCorners */
  static byCorners(x0: number, y0: number, x1: number, y1: number): BOX2I { return BOX2I.of(x0, y0, x1 - x0, y1 - y0); }
  /** BOX2::ByCenter( c, size ): c - size / 2 */
  static byCenter(cx: number, cy: number, w: number, h: number): BOX2I { return BOX2I.of(cx - idiv(w, 2), cy - idiv(h, 2), w, h); }
  clone(): BOX2I { const b = new BOX2I(); b.x = this.x; b.y = this.y; b.w = this.w; b.h = this.h; b.init = this.init; return b; }
  setOrigin(x: number, y: number): this { this.x = x; this.y = y; this.init = true; return this; }
  setSize(w: number, h: number): this { this.w = w; this.h = h; this.init = true; return this; }
  setEnd(x: number, y: number): this { return this.setSize(x - this.x, y - this.y); }
  setX(v: number): this { return this.setOrigin(v, this.y); }
  setY(v: number): this { return this.setOrigin(this.x, v); }
  offset(dx: number, dy: number): this { this.x += dx; this.y += dy; return this; }
  get endX(): number { return this.x + this.w; }
  get endY(): number { return this.y + this.h; }
  get right(): number { return this.x + this.w; }
  get bottom(): number { return this.y + this.h; }
  /** GetLeft / GetTop: the smaller edge */
  get left(): number { return this.w < 0 ? this.x + this.w : this.x; }
  get top(): number { return this.h < 0 ? this.y + this.h : this.y; }
  /** Centre(): pos + size / 2 */
  get centreX(): number { return this.x + idiv(this.w, 2); }
  get centreY(): number { return this.y + idiv(this.h, 2); }
  normalize(): this {
    if (this.h < 0) { this.h = -this.h; this.y = this.y - this.h; }
    if (this.w < 0) { this.w = -this.w; this.x = this.x - this.w; }
    return this;
  }
  inflate(dx: number, dy: number = dx): this {
    [this.x, this.w] = inflateAxis(this.x, this.w, dx);
    [this.y, this.h] = inflateAxis(this.y, this.h, dy);
    return this;
  }
  merge(r: BOX2I): this {
    if (!this.init) { if (r.init) { this.x = r.x; this.y = r.y; this.w = r.w; this.h = r.h; this.init = true; } return this; }
    this.normalize();
    const o = r.clone().normalize();
    const ex = Math.max(this.endX, o.endX), ey = Math.max(this.endY, o.endY);
    this.x = Math.min(this.x, o.x); this.y = Math.min(this.y, o.y);
    return this.setEnd(ex, ey);
  }
  mergePt(px: number, py: number): this {
    if (!this.init) { this.x = px; this.y = py; this.w = 0; this.h = 0; this.init = true; return this; }
    this.normalize();
    const ex = Math.max(this.endX, px), ey = Math.max(this.endY, py);
    this.x = Math.min(this.x, px); this.y = Math.min(this.y, py);
    return this.setEnd(ex, ey);
  }
  /** [x, y, w, h] */
  get arr(): [number, number, number, number] { return [this.x, this.y, this.w, this.h]; }
}
/** BOX2::inflateAxis */
function inflateAxis(pos: number, size: number, delta: number): [number, number] {
  if (size >= 0) {
    if (size < -2 * delta) return [pos + idiv(size, 2), 0];
    const lo = clampInt(pos - delta), hi = clampInt(pos + size + delta);
    return [lo, hi - lo];
  }
  if (size > 2 * delta) return [pos - idiv(size, 2), 0];
  const hi = clampInt(pos + delta), lo = clampInt(pos + size - delta);
  return [hi, lo - hi];
}

// ---------------------------------------------------------------- EDA_ANGLE / RotatePoint (libs/kimath)
/** EDA_ANGLE::foldToTwoPeriods */
const fold = (v: number, period: number): number => (!isFinite(v) ? 0 : Math.abs(v) < 2 * period ? v : (v % period) + (v < 0 || Object.is(v, -0) ? -period : period));
/** EDA_ANGLE::Normalize: into [0, 360) */
export function normDeg(a: number): number {
  let v = fold(a, 360);
  while (v < -0) v += 360;
  while (v >= 360) v -= 360;
  return v;
}
/** EDA_ANGLE::DEGREES_TO_RADIANS */
export const DEG2RAD = Math.PI / 180.0;
const SQRT1_2 = Math.SQRT1_2;
/** EDA_ANGLE::Sin / Cos: exact on the eighths of a turn (of the normalised angle), else sin( AsRadians() ) of the angle */
export function angSin(deg: number): number {
  const t = normDeg(deg);
  if (t === 0 || t === 180) return 0; if (t === 45 || t === 135) return SQRT1_2; if (t === 225 || t === 315) return -SQRT1_2;
  if (t === 90) return 1; if (t === 270) return -1;
  return Math.sin(deg * DEG2RAD);
}
export function angCos(deg: number): number {
  const t = normDeg(deg);
  if (t === 0) return 1; if (t === 180) return -1; if (t === 90 || t === 270) return 0;
  if (t === 45 || t === 315) return SQRT1_2; if (t === 135 || t === 225) return -SQRT1_2;
  return Math.cos(deg * DEG2RAD);
}
/** RotatePoint( int* x, int* y, angle ) (trigo.cpp): exact on the quarter turns, KiROUND otherwise */
export function rotatePoint(x: number, y: number, deg: number): [number, number] {
  const a = normDeg(deg);
  if (a === 0) return [x, y];
  if (a === 90) return [y, -x];
  if (a === 180) return [-x, -y];
  if (a === 270) return [-y, x];
  const s = angSin(a), c = angCos(a);
  return [kiRound(y * s + x * c), kiRound(y * c - x * s)];
}
/** RotatePoint( p, centre, angle ) */
export function rotateAbout(x: number, y: number, cx: number, cy: number, deg: number): [number, number] {
  const [rx, ry] = rotatePoint(i32(x - cx), i32(y - cy), deg);
  return [i32(rx + cx), i32(ry + cy)];
}

// ---------------------------------------------------------------- the Newstroke glyph widths
const STROKE_FONT_SCALE = 1.0 / 21.0;
let WIDTHS: Float64Array | null = null;
/** glyph j's width: ( c1 - 'R' ) * STROKE_FONT_SCALE - ( c0 - 'R' ) * STROKE_FONT_SCALE, as loadNewStrokeFont has it */
function glyphWidths(): Float64Array {
  if (WIDTHS) return WIDTHS;
  const w = new Float64Array(NEWSTROKE_GLYPH_COUNT);
  let j = 0;
  for (let r = 0; r < NEWSTROKE_BEARING_COUNTS.length; r++) {
    const c0 = NEWSTROKE_BEARING_RUNS.charCodeAt(2 * r), c1 = NEWSTROKE_BEARING_RUNS.charCodeAt(2 * r + 1);
    const glyphStartX = (c0 - 82) * STROKE_FONT_SCALE, glyphEndX = (c1 - 82) * STROKE_FONT_SCALE;
    const width = glyphEndX - glyphStartX;
    for (let k = 0; k < NEWSTROKE_BEARING_COUNTS[r]; k++) w[j++] = width;
  }
  WIDTHS = w;
  return w;
}

// ---------------------------------------------------------------- MARKUP::MARKUP_PARSER (include/markup_parser.h)
export interface MarkupNode { type: "root" | "anyString" | "anyStringWithinBraces" | "url" | "subscript" | "superscript" | "overbar"; content?: string; children: MarkupNode[] }
const isIdStart = (c: string): boolean => /[A-Za-z_]/.test(c);
const isIdChar = (c: string): boolean => /[A-Za-z0-9_]/.test(c);

/** The PEGTL grammar of markup_parser.h run over the code points of `s`, with its parse_tree selector (content kept on
 *  anyString, anyStringWithinBraces and url; empty sub/superscript and overbar nodes discarded). */
export function parseMarkupTree(s: string): MarkupNode {
  const cps = Array.from(s);
  const n = cps.length;
  // markup: sor< subscript, superscript, overbar >; returns [end, node] or null
  const braces = (p: number): [number, MarkupNode] | null => {
    const c = cps[p];
    const type = c === "_" ? "subscript" : c === "^" ? "superscript" : c === "~" ? "overbar" : null;
    if (!type || cps[p + 1] !== "{") return null;
    let q = p + 2;
    const node: MarkupNode = { type, children: [] };
    // until< string<'}'>, sor< anyStringWithinBraces, subscript, superscript, overbar > >
    for (;;) {
      if (q < n && cps[q] === "}") { q++; break; }
      const w = withinBraces(q);
      if (w) { node.children.push(w[1]); q = w[0]; continue; }
      const m = braces(q);
      if (m) { node.children.push(m[1]); q = m[0]; continue; }
      return null;   // eof (or nothing matched) before '}'
    }
    return [q, node];
  };
  const markupAt = (p: number): boolean => p < n && braces(p) !== null;
  // escapeSequence: '{' identifier '}'
  const escapeAt = (p: number): number => {
    if (cps[p] !== "{" || p + 1 >= n || !isIdStart(cps[p + 1])) return -1;
    let q = p + 2; while (q < n && isIdChar(cps[q])) q++;
    return q < n && cps[q] === "}" ? q + 1 : -1;
  };
  // anyStringWithinBraces: plus< sor< seq< not_at< markup >, escapeSequence >, seq< not_at< markup >, not_one<'}'> > > >
  const withinBraces = (p: number): [number, MarkupNode] | null => {
    let q = p;
    while (q < n && !markupAt(q)) {
      const e = escapeAt(q);
      if (e > 0) { q = e; continue; }
      if (cps[q] === "}") break;
      q++;
    }
    return q > p ? [q, { type: "anyStringWithinBraces", content: cps.slice(p, q).join(""), children: [] }] : null;
  };
  // url: ( "http://" | "https://" ) plus< not_one<' '> >
  const urlEnd = (p: number): number => {
    const head = (k: string): boolean => cps.slice(p, p + k.length).join("") === k;
    const h = head("http://") ? 7 : head("https://") ? 8 : 0;
    if (!h) return -1;
    let q = p + h; while (q < n && cps[q] !== " ") q++;
    return q > p + h ? q : -1;
  };
  const root: MarkupNode = { type: "root", children: [] };
  let p = 0;
  while (p < n) {
    // anything: sor< anyString, url, subscript, superscript, overbar >
    let q = p;
    while (q < n && !markupAt(q) && urlEnd(q) < 0) q++;   // anyString: plus< seq< not_at< markup >, not_at< url >, any > >
    if (q > p) { root.children.push({ type: "anyString", content: cps.slice(p, q).join(""), children: [] }); p = q; continue; }
    const u = urlEnd(p);
    if (u > 0) { root.children.push({ type: "url", content: cps.slice(p, u).join(""), children: [] }); p = u; continue; }
    const m = braces(p);
    if (m) { root.children.push(m[1]); p = m[0]; continue; }
    break;   // cannot happen: anyString takes any character that starts no markup
  }
  // discard_empty::on< superscript, subscript, overbar >
  const prune = (node: MarkupNode): void => { node.children = node.children.filter((c) => { prune(c); return c.content !== undefined || c.children.length > 0; }); };
  prune(root);
  return root;
}

// ---------------------------------------------------------------- STROKE_FONT::GetTextAsGlyphs and drawMarkup
const SUPER_SUB_SIZE = 0.8, SUB_OFFSET = 0.15, SUPER_OFFSET = -0.35, INTER_CHAR = 0.2, TAB_WIDTH = 4;
const STYLE_SUB = 1, STYLE_SUPER = 2;
/** STROKE_FONT::GetTextAsGlyphs without glyphs: the box of one run and the next cursor x. */
function strokeRun(text: string, sizeX: number, sizeY: number, px: number, py: number, style: number): { box: BOX2I; nextX: number } {
  const widths = glyphWidths();
  let cx = px, cy = py;
  let gx = sizeX, gy = sizeY;
  const spaceWidth = widths[0];
  let charCount = 0;
  if (style & (STYLE_SUB | STYLE_SUPER)) {
    gx = gx * SUPER_SUB_SIZE; gy = gy * SUPER_SUB_SIZE;
    cy = toInt(cy + gy * ((style & STYLE_SUB) ? SUB_OFFSET : SUPER_OFFSET));
  }
  for (const ch of text) {
    const c = ch.codePointAt(0) as number;
    if (c === 9) {
      charCount = (idiv(charCount, TAB_WIDTH) + 1) * TAB_WIDTH - 1;
      let newCursor = toInt(px + sizeX * charCount + sizeX * spaceWidth);
      while (sizeX > 0 && newCursor <= cx) { charCount += TAB_WIDTH; newCursor += sizeX * TAB_WIDTH; }
      cx = newCursor;
    } else if (c === 32) {
      cx += kiRound(gx * spaceWidth);
    } else {
      let dd = c - 32;
      if (dd < 0 || dd >= widths.length) dd = 63 - 32;   // '?'
      cx += kiRound(widths[dd] * gx);
    }
    ++charCount;
  }
  const box = new BOX2I().setOrigin(px, py);
  box.setEnd(cx - kiRound(gx * INTER_CHAR), toInt(cy - gy));
  box.normalize();
  return { box, nextX: cx };
}
/** ::drawMarkup( aBoundingBox, nullptr, … ) over one node: returns the next position's x (y never changes). */
function markupBox(box: BOX2I, node: MarkupNode, px: number, py: number, sizeX: number, sizeY: number, style: number): number {
  let nx = px;
  let st = style;
  if (node.type !== "root") {
    if (node.type === "subscript") st |= STYLE_SUB; else if (node.type === "superscript") st |= STYLE_SUPER;
    if (node.content !== undefined) {
      const r = strokeRun(node.content, sizeX, sizeY, nx, py, st);
      nx = r.nextX;
      box.merge(r.box);
    }
  }
  for (const c of node.children) nx = markupBox(box, c, nx, py, sizeX, sizeY, st);
  return nx;
}
/** FONT::StringBoundaryLimits for the stroke font: the markup's box from the origin, inflated by KiROUND( 1.5 x pen ). */
export function stringBoundaryLimits(text: string, sizeX: number, sizeY: number, thickness: number): [number, number] {
  const box = new BOX2I();
  markupBox(box, parseMarkupTree(text), 0, 0, sizeX, sizeY, 0);
  box.inflate(kiRound(thickness * 1.5));
  return [box.w, box.h];
}
/** STROKE_FONT::GetInterline: METRICS::GetInterline( h ) (h x 1.68) x 0.9583 */
export const strokeInterline = (h: number): number => h * 1.68 * 0.9583;

// ---------------------------------------------------------------- EDA_TEXT
export type HJust = -1 | 0 | 1;   // GR_TEXT_H_ALIGN_LEFT / CENTER / RIGHT
export type VJust = -1 | 0 | 1;   // GR_TEXT_V_ALIGN_TOP / CENTER / BOTTOM
/** The EDA_TEXT state GetTextBox reads, in IU. */
export interface EdaText {
  /** GetShownText( FOR_CANVAS ) */
  shown: string;
  /** GetDrawPos(): the text position for every schematic text but SCH_TEXTBOX */
  posX: number; posY: number;
  sizeX: number; sizeY: number;
  /** GetTextThickness() as read (after MigrateLegacyBoldStrokeWidth) */
  thickness: number;
  bold: boolean; italic: boolean; mirrored: boolean;
  h: HJust; v: VJust;
  /** degrees */
  angle: number;
  lineSpacing: number;
  multiline: boolean;
  visible: boolean;
}
/** GetPenSizeForBold / Normal, ClampTextPenSize (gr_text.cpp) */
export const penSizeForBold = (s: number): number => kiRound(s / 5.0);
export const penSizeForNormal = (s: number): number => kiRound(s / 8.0);
export function clampTextPenSize(pen: number, sizeX: number, sizeY: number, strict = false): number {
  const size = Math.min(Math.abs(sizeX), Math.abs(sizeY));
  return Math.min(pen, kiRound(size * (strict ? 0.18 : 0.25)));
}
const BOLD_STROKE_MULTIPLIER = 1.6;
/** EDA_TEXT::GetEffectiveTextPenWidth( aDefaultPenWidth ) for the stroke font */
export function effectiveTextPenWidth(t: Pick<EdaText, "thickness" | "bold" | "sizeX" | "sizeY">, defaultPen = 0): number {
  let pen = t.thickness;
  if (pen <= 1) {
    pen = defaultPen;
    if (t.bold) pen = penSizeForBold(t.sizeX);
    else if (pen <= 1) pen = penSizeForNormal(t.sizeX);
  } else if (t.bold) pen = kiRound(pen * BOLD_STROKE_MULTIPLIER);
  return clampTextPenSize(pen, t.sizeX, t.sizeY);
}
/** wxStringSplit( text, strings, '\n' ): a trailing empty piece is dropped */
export function splitLines(text: string): string[] {
  const out: string[] = []; let tmp = "";
  for (const ch of text) { if (ch === "\n") { out.push(tmp); tmp = ""; } else tmp += ch; }
  if (tmp) out.push(tmp);
  return out;
}
const ITALIC_TILT = 1.0 / 8;
/** EDA_TEXT::GetTextBox( nullptr, aLine ) for the stroke font. */
export function getTextBox(t: EdaText, aLine = -1): BOX2I {
  let text = t.shown;
  let strings: string[] = [];
  const thickness = effectiveTextPenWidth(t);
  if (t.multiline) {
    strings = splitLines(text);
    if (strings.length) text = aLine >= 0 && aLine < strings.length ? strings[aLine] : strings[0];
  }
  let extents = stringBoundaryLimits(text, t.sizeX, t.sizeY, thickness);
  let overbarOffset = 0;
  let tw = extents[0], th = extents[1];
  const px = t.posX;
  let py = t.posY;
  const fudge = kiRound(extents[1] * 0.17);
  th += fudge;   // IsStroke()
  const interline = kiRound(strokeInterline(t.sizeY) * t.lineSpacing);
  if (t.multiline && aLine > 0 && aLine < strings.length) py -= aLine * interline;
  if (text.includes("~{")) overbarOffset = idiv(extents[1], 6);
  const bbox = new BOX2I().setOrigin(px, py);
  if (t.multiline && aLine < 0 && strings.length > 1) {
    for (let ii = 1; ii < strings.length; ii++) {
      extents = stringBoundaryLimits(strings[ii], t.sizeX, t.sizeY, thickness);
      tw = Math.max(tw, extents[0]);
    }
    th += (strings.length - 1) * interline;
  }
  th += overbarOffset;
  bbox.setSize(tw, th);
  const italicOffset = t.italic ? kiRound(t.sizeY * ITALIC_TILT) : 0;
  if (t.h === -1) { if (t.mirrored) bbox.setX(bbox.x - (bbox.w - italicOffset)); }
  else if (t.h === 0) bbox.setX(bbox.x - idiv(bbox.w - italicOffset, 2));
  else if (!t.mirrored) bbox.setX(bbox.x - (bbox.w - italicOffset));
  if (t.v === -1) bbox.offset(0, -fudge);
  else if (t.v === 0) bbox.setY(bbox.y - idiv(bbox.h, 2));
  else { bbox.setY(bbox.y - bbox.h); bbox.offset(0, fudge); }
  bbox.normalize();
  return bbox;
}
