// fab/outline-font.ts — text set in an outline (TrueType / OpenType) font, as the polygons a plot fills.
//
// pcbnew plots such a text from the glyph outlines of the font file (OUTLINE_FONT::getTextAsGlyphs) and stores
// them in the board as (render_cache …).  A text edited here has no such cache, so the outlines are drawn from
// the same font file: the editor holds the files of the project's fonts (KiCadCanvas.setFontData — Google Fonts
// and the fonts collaborators uploaded) and this module reads the glyphs out of them.
//
// The layout is KiCad's: an em of 1.4 × the text height (m_outlineFontSizeCompensation), lines 1.68 × the height
// apart, the block placed by FONT::getLinePositions, sub/superscripts at 0.64 and an overbar 1.23 heights up.
//
// Hinting: OUTLINE_FONT::LoadGlyphContours loads each glyph with FT_Load_Glyph( face, index, FT_LOAD_NO_BITMAP ),
// without FT_LOAD_NO_HINTING, so FreeType grid-fits the outline at the face size (1433 26.6 points at 1152 dpi,
// about 358 ppem): the TrueType bytecode interpreter for a glyph with instructions, the CFF hinter for CFF, the
// autofitter otherwise.  Those are FreeType's own: fab/freetype.ts runs FreeType 2.13.2 built for the browser
// (server/scripts/freetype-wasm) on the same font file, and the hinted outline it leaves in the glyph slot is
// what is emboldened and decomposed here.  Until that module is loaded (fab/index.ts fetches it with the writers),
// or for a font file FreeType does not open, the glyph is read unhinted with opentype.js.  The advances are
// HarfBuzz's either way (hb_ft loads them with FT_LOAD_NO_HINTING).
import opentype from "opentype.js";
import { gposKerning } from "./gpos-kern";
import { fracture, union } from "./poly";
import { type Pt } from "./prims";
import { bezierPolyD } from "./bezier";
import { hintedGlyph } from "./freetype";

interface FontBytes { data: ArrayBuffer; bold: boolean; italic: boolean }
interface CanvasFonts { fontData?(face: string, bold: boolean, italic: boolean): FontBytes | null }
interface PathCmd { type: string; x?: number; y?: number; x1?: number; y1?: number; x2?: number; y2?: number }
interface OtGlyph { index: number; advanceWidth?: number; getPath(x: number, y: number, size: number): { commands: PathCmd[] }; points?: { x: number; y: number; onCurve: boolean; lastPointOfContour: boolean }[] }
interface OtFont { unitsPerEm: number; outlinesFormat?: string; stringToGlyphs(s: string): OtGlyph[]; charToGlyph(c: string): OtGlyph; getKerningValue(a: OtGlyph, b: OtGlyph): number }
interface Held { font: OtFont; data: ArrayBuffer; kern: Map<string, (l: number, r: number) => number> }

const EM = 1.4;            // OUTLINE_FONT::m_outlineFontSizeCompensation
const INTERLINE = 1.68;    // METRICS::m_InterlinePitch
const SUPERSUB = 0.64;     // m_subscriptSuperscriptSize
const SUB_DROP = 0.25 * EM, SUPER_RISE = 0.45 * EM;   // GetSuperSubBaselineOffset, in sizes of the run
const OVERBAR = 1.23;      // METRICS::m_OverbarHeight
// outline_font.h faceSize() = int( m_faceSize 16 × m_charSizeScaler 64 × 1.4 ) and subscriptSize() = KiROUND( 0.64 × that ):
// FT_Set_Char_Size( face, 0, scaler, GLYPH_RESOLUTION 1152, 0 ) makes an em scaler × 16 FreeType 26.6 units, and the
// decomposer's GLYPH_SIZE_SCALER ( 72 / 1152 ) brings that to scaler units an em.
const FACE_SIZE = Math.trunc(16 * 64 * EM), SUB_SIZE = Math.round(FACE_SIZE * SUPERSUB);
const FONT_ERROR = 2;      // ADVANCED_CFG m_FontErrorSize, in those units
// LoadGlyphContours: FT_Set_Transform with a 12 degree slant for a family without an italic (FT_Fixed matrix)
const ITAL_ANGLE = Math.fround(Math.fround(-Math.PI * 12) / 180);
const ITAL_XX = Math.trunc(Math.cos(ITAL_ANGLE) * 0x10000), ITAL_XY = Math.trunc(-Math.sin(ITAL_ANGLE) * 0x10000);
/** FT_MulFix: ( a × b ) / 65536 rounded, halves away from zero */
const mulFix = (a: number, b: number): number => { const v = a * b; return Math.sign(v) * Math.floor((Math.abs(v) + 0x8000) / 0x10000); };

const PARSED = new WeakMap<ArrayBuffer, Held | null>();
function parsed(data: ArrayBuffer): Held | null {
  let f = PARSED.get(data);
  if (f === undefined) {
    try { f = { font: (opentype as unknown as { parse(b: ArrayBuffer): OtFont }).parse(data), data, kern: new Map() }; } catch (e) { f = null; }
    PARSED.set(data, f);
  }
  return f;
}

/** The script HarfBuzz would shape a run in, as far as kerning tables differ by it. */
function scriptOf(text: string): string {
  for (const ch of text) { const c = ch.codePointAt(0)!; if (c >= 0x400 && c <= 0x52f) return "cyrl"; if (c >= 0x370 && c <= 0x3ff) return "grek"; if (c > 0x40 && c < 0x250) return "latn"; }
  return "latn";
}
/** The glyphs of a run: ligatures applied where opentype.js can read the font's substitutions, else letter by letter. */
function glyphsOf(font: OtFont, text: string): OtGlyph[] {
  try { return font.stringToGlyphs(text); } catch (e) { return [...text].map((c) => font.charToGlyph(c)); }
}
/** The advance adjustment between two glyphs, font units: GPOS pair kerning, else the old 'kern' table. */
function kerning(h: Held, script: string, a: OtGlyph, b: OtGlyph): number {
  let k = h.kern.get(script); if (!k) { k = gposKerning(h.data, script); h.kern.set(script, k); }
  const v = k(a.index, b.index); if (v) return v;
  try { return h.font.getKerningValue(a, b) || 0; } catch (e) { return 0; }
}

/** The font a text is drawn with: the file held for the face in that style, and whether it has to be slanted. */
function fontFor(face: string, bold: boolean, italic: boolean): { font: Held; slant: boolean; bold: boolean } | null {
  const K = (globalThis as unknown as { KiCadCanvas?: CanvasFonts }).KiCadCanvas;
  if (!K || typeof K.fontData !== "function") return null;
  // the style asked for; failing that whatever of the family is held (a text made bold after its font was loaded)
  for (const [b, i] of [[bold, italic], [false, italic], [bold, false], [false, false]] as [boolean, boolean][]) {
    const held = K.fontData(face, b, i); if (!held) continue;
    const font = parsed(held.data); if (!font) continue;
    // fontconfig's FF_MISSING_BOLD / FF_MISSING_ITAL: the style is made from the file at hand (m_fakeBold, m_fakeItal)
    return { font, slant: italic && !held.italic, bold: bold && !held.bold };
  }
  return null;
}
/** Whether a text in this face can be plotted from its font file. */
export function outlineFontHeld(face: string, bold: boolean, italic: boolean): boolean { return !!fontFor(face, bold, italic); }

interface Run { text: string; sup: boolean; sub: boolean; overs: number[] }
/** KiCad's markup (MARKUP_PARSER): ^{…} superscript, _{…} subscript, ~{…} overbar; nested runs inherit.  Each ~{…}
 *  node is numbered so that drawMarkup's one bar spans all of it; a node with no text is a run of "". */
function runs(line: string): { runs: Run[]; overCount: number } {
  const out: Run[] = []; let overCount = 0;
  const walk = (s: string, sup: boolean, sub: boolean, overs: number[], node: boolean): void => {
    let plain = "";
    const flush = (): void => { if (plain) { out.push({ text: plain, sup, sub, overs }); plain = ""; } };
    if (node && !s) out.push({ text: "", sup, sub, overs });
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if ((c === "^" || c === "_" || c === "~") && s[i + 1] === "{") {
        let depth = 1, j = i + 2;
        for (; j < s.length && depth; j++) { if (s[j] === "{") depth++; else if (s[j] === "}") depth--; }
        if (!depth) {
          flush();
          walk(s.slice(i + 2, j - 1), sup || c === "^", sub || c === "_", c === "~" ? overs.concat(overCount++) : overs, true);
          i = j - 1; continue;
        }
      }
      plain += c;
    }
    flush();
  };
  walk(line, false, false, [], false);
  return { runs: out, overCount };
}

// ---------------------------------------------------------------- FreeType's outline (FT_Outline) and what KiCad does to it

/** FT_CURVE_TAG_ON / _CONIC / _CUBIC */
const TAG_ON = 1, TAG_CONIC = 0, TAG_CUBIC = 2;
/** FT_Outline: points in 26.6 (y up), their tags, and the index of each contour's last point. */
export interface FtOutline { x: number[]; y: number[]; tags: number[]; contours: number[] }

/** ftcalc.c FT_MulDiv (64-bit): ( a × b + c / 2 ) / c with the signs moved out; 0x7FFFFFFF for c = 0. */
function mulDiv(a: number, b: number, c: number): number {
  let s = 1;
  if (a < 0) { a = -a; s = -s; }
  if (b < 0) { b = -b; s = -s; }
  if (c < 0) { c = -c; s = -s; }
  const d = c > 0 ? Number((BigInt(a) * BigInt(b) + BigInt(Math.floor(c / 2))) / BigInt(c)) : 0x7FFFFFFF;
  return s < 0 ? -d : d;
}
/** FT_MSB: the index of the highest set bit of a 32-bit value. */
const msb = (x: number): number => 31 - Math.clz32(x);
/**
 * fttrigon.c FT_Vector_NormLen: the vector made a unit one in 16.16 by Newton's iterations on the reciprocal length,
 * its length returned, all in the 32-bit integer arithmetic of the C (the wrap-arounds included).
 */
export function vectorNormLen(v: { x: number; y: number }): number {
  let x_ = v.x | 0, y_ = v.y | 0;
  let x = x_ >>> 0, y = y_ >>> 0; let sx = 1, sy = 1;
  // FT_MOVE_SIGN
  if (x_ < 0) { x = (0 - x) >>> 0; sx = -sx; }
  if (y_ < 0) { y = (0 - y) >>> 0; sy = -sy; }
  // trivial cases
  if (x === 0) { if (y > 0) v.y = sy * 0x10000; return y; }
  else if (y === 0) { if (x > 0) v.x = sx * 0x10000; return x; }
  // estimate length and prenormalize by shifting so that the new approximate length is between 2/3 and 4/3
  let l = (x > y ? x + (y >>> 1) : y + (x >>> 1)) >>> 0;
  let shift = 31 - msb(l);
  shift -= 15 + (l >= (0xAAAAAAAA >>> shift) ? 1 : 0);
  if (shift > 0) {
    x = (x << shift) >>> 0; y = (y << shift) >>> 0;
    // re-estimate length for tiny vectors
    l = (x > y ? x + (y >>> 1) : y + (x >>> 1)) >>> 0;
  } else { x >>>= -shift; y >>>= -shift; l >>>= -shift; }
  // lower linear approximation for reciprocal length minus one
  let b = (0x10000 - (l | 0)) | 0;
  x_ = x | 0; y_ = y | 0;
  let u: number, w: number, z: number;
  // Newton's iterations
  do {
    u = (x_ + (Math.imul(x_, b) >> 16)) >>> 0;
    w = (y_ + (Math.imul(y_, b) >> 16)) >>> 0;
    // normalized squared length in the parentheses approaches 2^32
    z = Math.trunc(-((Math.imul(u, u) + Math.imul(w, w)) | 0) / 0x200) | 0;
    z = Math.trunc(Math.imul(z, (0x10000 + b) >> 8) / 0x10000) | 0;
    b = (b + z) | 0;
  } while (z > 0);
  v.x = sx < 0 ? -u : u;
  v.y = sy < 0 ? -w : w;
  // conversion to signed helps to recover from likely wrap around
  l = (0x10000 + Math.trunc(((Math.imul(u, x) + Math.imul(w, y)) | 0) / 0x10000)) >>> 0;
  if (shift > 0) l = (l + (1 << (shift - 1))) >>> shift;
  else l = (l << -shift) >>> 0;
  return l;
}
/** ftoutln.c FT_Outline_Get_Orientation: the sign of the area spanned by the control points (nonzero winding). */
function outlineOrientation(o: FtOutline): "truetype" | "postscript" | "none" {
  const n = o.x.length;
  if (n <= 0) return "truetype";
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  for (let i = 0; i < n; i++) { xMin = Math.min(xMin, o.x[i]); xMax = Math.max(xMax, o.x[i]); yMin = Math.min(yMin, o.y[i]); yMax = Math.max(yMax, o.y[i]); }
  // handle collapsed outlines to avoid undefined FT_MSB
  if (xMin === xMax || yMin === yMax) return "none";
  // reject values large outlines
  if (xMin < -0x1000000 || yMin < -0x1000000 || xMax > 0x1000000 || yMax > 0x1000000) return "none";
  const xshift = Math.max(msb((Math.abs(xMax) | Math.abs(xMin)) >>> 0) - 14, 0);
  const yshift = Math.max(msb((yMax - yMin) >>> 0) - 14, 0);
  let area = 0, last = -1;
  for (const end of o.contours) {
    const first = last + 1; last = end;
    let px = o.x[last] >> xshift, py = o.y[last] >> yshift;
    for (let k = first; k <= last; k++) {
      const cx = o.x[k] >> xshift, cy = o.y[k] >> yshift;
      area += (cy - py) * (cx + px);
      px = cx; py = cy;
    }
  }
  return area > 0 ? "postscript" : area < 0 ? "truetype" : "none";
}
/**
 * ftoutln.c FT_Outline_EmboldenXY: every contour grown by half the strength each way, each point pushed along the
 * bisector of its in and out edges (no push at a turn sharper than about 160 degrees, less where a segment would
 * collapse).  OUTLINE_FONT::LoadGlyphContours calls FT_Outline_Embolden( outline, 1 << 6 ) for a fake bold.
 */
export function outlineEmboldenXY(o: FtOutline, xstrength: number, ystrength: number): void {
  xstrength = Math.trunc(xstrength / 2); ystrength = Math.trunc(ystrength / 2);
  if (xstrength === 0 && ystrength === 0) return;
  const orientation = outlineOrientation(o);
  if (orientation === "none") return;
  const P = { x: o.x, y: o.y };
  let last = -1;
  for (const end of o.contours) {
    const first = last + 1; last = end;
    let inV = { x: 0, y: 0 }, anchor = { x: 0, y: 0 };
    let lIn = 0, lAnchor = 0;
    let i: number, j: number, k: number;
    // counter j cycles though the points; counter i advances only when points are moved; anchor k marks the first moved point
    for (i = last, j = first, k = -1; j !== i && i !== k; j = j < last ? j + 1 : first) {
      let out: { x: number; y: number }, lOut: number;
      if (j !== k) {
        out = { x: P.x[j] - P.x[i], y: P.y[j] - P.y[i] };
        lOut = vectorNormLen(out);
        if (lOut === 0) continue;
      } else { out = { x: anchor.x, y: anchor.y }; lOut = lAnchor; }
      if (lIn !== 0) {
        if (k < 0) { k = i; anchor = { x: inV.x, y: inV.y }; lAnchor = lIn; }
        let d = mulFix(inV.x, out.x) + mulFix(inV.y, out.y);
        const shift = { x: 0, y: 0 };
        // shift only if turn is less than ~160 degrees
        if (d > -0xF000) {
          d = d + 0x10000;
          // shift components along lateral bisector in proper orientation
          shift.x = inV.y + out.y;
          shift.y = inV.x + out.x;
          if (orientation === "truetype") shift.x = -shift.x; else shift.y = -shift.y;
          // restrict shift magnitude to better handle collapsing segments
          let q = mulFix(out.x, inV.y) - mulFix(out.y, inV.x);
          if (orientation === "truetype") q = -q;
          const l = Math.min(lIn, lOut);
          // non-strict inequalities avoid divide-by-zero when q == l == 0
          if (mulFix(xstrength, q) <= mulFix(l, d)) shift.x = mulDiv(shift.x, xstrength, d);
          else shift.x = mulDiv(shift.x, l, q);
          if (mulFix(ystrength, q) <= mulFix(l, d)) shift.y = mulDiv(shift.y, ystrength, d);
          else shift.y = mulDiv(shift.y, l, q);
        }
        for (; i !== j; i = i < last ? i + 1 : first) { P.x[i] += xstrength + shift.x; P.y[i] += ystrength + shift.y; }
      } else i = j;
      inV = out; lIn = lOut;
    }
  }
}

/**
 * The glyph as the font file holds it, unhinted (until fab/freetype.ts has FreeType loaded, see the module notes): a TrueType glyph's own points
 * (on-curve and conic), a CFF glyph's path as the PostScript builder lays it (moveto, lineto, the two cubic controls
 * of a curveto, ps_builder_close_contour dropping a last point that repeats the first); points scaled to 26.6 at the
 * scaler and slanted by the fake-italic FT_Set_Transform.
 */
function glyphOutline(glyph: OtGlyph, font: OtFont, s26: number, slant: boolean): FtOutline {
  const o: FtOutline = { x: [], y: [], tags: [], contours: [] };
  const put = (fx: number, fyUp: number, tag: number): void => {
    let X = Math.round(fx * s26); const Y = Math.round(fyUp * s26);
    if (slant) X = mulFix(X, ITAL_XX) + mulFix(Y, ITAL_XY);
    o.x.push(X); o.y.push(Y); o.tags.push(tag);
  };
  const upem = font.unitsPerEm;
  const commands = glyph.getPath(0, 0, upem).commands;      // also makes opentype.js read a TrueType glyph's points
  if (font.outlinesFormat === "truetype") {
    for (const p of glyph.points || []) { put(p.x, p.y, p.onCurve ? TAG_ON : TAG_CONIC); if (p.lastPointOfContour) o.contours.push(o.x.length - 1); }
    return o;
  }
  let first = -1;
  const close = (): void => {
    if (first < 0) return;
    const n = o.x.length;
    if (first === n) { first = -1; return; }
    if (n - first > 1 && o.x[first] === o.x[n - 1] && o.y[first] === o.y[n - 1] && o.tags[n - 1] === TAG_ON) { o.x.pop(); o.y.pop(); o.tags.pop(); }
    if (first === o.x.length - 1) { o.x.pop(); o.y.pop(); o.tags.pop(); }
    else o.contours.push(o.x.length - 1);
    first = -1;
  };
  for (const c of commands) {
    // getPath( 0, 0, upem ) is in font units with y down
    if (c.type === "M") { close(); first = o.x.length; put(c.x!, -c.y!, TAG_ON); }
    else if (c.type === "L") put(c.x!, -c.y!, TAG_ON);
    else if (c.type === "C") { put(c.x1!, -c.y1!, TAG_CUBIC); put(c.x2!, -c.y2!, TAG_CUBIC); put(c.x!, -c.y!, TAG_ON); }
    else if (c.type === "Q") { put(c.x1!, -c.y1!, TAG_CONIC); put(c.x!, -c.y!, TAG_ON); }
    else if (c.type === "Z") close();
  }
  close();
  return o;
}

/**
 * ftoutln.c FT_Outline_Decompose with OUTLINE_DECOMPOSER's callbacks (shift 0, delta 0): moveTo starts a contour,
 * lineTo adds the point, conic and cubic arcs go through BEZIER_POLY at m_FontErrorSize, a point equal to the last
 * one is not repeated, and every contour is closed by a line back to its start.  Points in scaler units
 * (GLYPH_SIZE_SCALER = 72 / 1152 of the 26.6 values).  null for an outline FreeType calls invalid.
 */
function decompose(o: FtOutline): Pt[][] | null {
  const out: Pt[][] = []; let cur: Pt[] = []; let lastEnd: Pt = [0, 0];
  const V = (x: number, y: number): Pt => [x / 16, y / 16];
  const add = (p: Pt): void => { const b = cur[cur.length - 1]; if (!b || b[0] !== p[0] || b[1] !== p[1]) cur.push(p); };
  const moveTo = (x: number, y: number): void => { lastEnd = V(x, y); cur = []; out.push(cur); add(lastEnd); };
  const lineTo = (x: number, y: number): void => { lastEnd = V(x, y); add(lastEnd); };
  const curveTo = (ctl: Pt[], x: number, y: number): void => { const e = V(x, y); for (const p of bezierPolyD([lastEnd, ...ctl, e], FONT_ERROR)) add(p); lastEnd = e; };
  const div2 = (v: number): number => Math.trunc(v / 2);
  let last = -1;
  for (const end of o.contours) {
    const first = last + 1; last = end;
    if (last < first) return null;
    let limit = last;
    let sx = o.x[first], sy = o.y[first];
    const lx = o.x[last], ly = o.y[last];
    let cx = sx, cy = sy;
    let point = first;
    let tag = o.tags[first];
    // a contour cannot start with a cubic control point
    if (tag === TAG_CUBIC) return null;
    if (tag === TAG_CONIC) {
      // first point is conic control.  Yes, this happens.
      if (o.tags[last] === TAG_ON) { sx = lx; sy = ly; limit--; }
      else { sx = div2(sx + lx); sy = div2(sy + ly); }
      point--;
    }
    moveTo(sx, sy);
    let closed = false;
    while (point < limit) {
      point++;
      tag = o.tags[point];
      if (tag === TAG_ON) { lineTo(o.x[point], o.y[point]); continue; }
      if (tag === TAG_CONIC) {
        cx = o.x[point]; cy = o.y[point];
        for (;;) {
          if (point < limit) {
            point++;
            const t = o.tags[point], vx = o.x[point], vy = o.y[point];
            if (t === TAG_ON) { curveTo([V(cx, cy)], vx, vy); break; }
            if (t !== TAG_CONIC) return null;
            const mx = div2(cx + vx), my = div2(cy + vy);
            curveTo([V(cx, cy)], mx, my);
            cx = vx; cy = vy;
            continue;
          }
          curveTo([V(cx, cy)], sx, sy); closed = true; break;
        }
        if (closed) break;
        continue;
      }
      // FT_CURVE_TAG_CUBIC
      if (point + 1 > limit || o.tags[point + 1] !== TAG_CUBIC) return null;
      point += 2;
      const c1 = V(o.x[point - 2], o.y[point - 2]), c2 = V(o.x[point - 1], o.y[point - 1]);
      if (point <= limit) { curveTo([c1, c2], o.x[point], o.y[point]); continue; }
      curveTo([c1, c2], sx, sy); closed = true; break;
    }
    // close the contour with a line segment
    if (!closed) lineTo(sx, sy);
  }
  return out;
}

/**
 * OUTLINE_FONT::LoadGlyphContours and OUTLINE_DECOMPOSER::OutlineToSegments: the glyph at FreeType's size for the
 * scaler (points in 26.6, slanted by the fake-italic matrix), emboldened by FT_Outline_Embolden( 1 << 6 ) for a
 * fake bold, decomposed with curves by BEZIER_POLY at m_FontErrorSize; (x, y) in scaler units, y up, from the
 * glyph's origin.  A glyph that cannot be read is the tofu box.
 */
function contours(held: Held, glyph: OtGlyph, scaler: number, slant: boolean, fakeBold: boolean, advance26: number): Pt[][] {
  const font = held.font, s26 = scaler * 16 / font.unitsPerEm;
  let out: Pt[][] | null = null;
  try {
    // FreeType's hinted outline (a failed load or a bitmap glyph is the tofu box, as LoadGlyphContours returns false)
    const h = hintedGlyph(held.data, glyph.index, scaler, slant);
    const o = h === "error" ? null : h || glyphOutline(glyph, font, s26, slant);
    if (!o) throw new Error("glyph");
    if (fakeBold) outlineEmboldenXY(o, 1 << 6, 1 << 6);
    out = decompose(o);
  } catch (e) { out = null; }
  if (!out) {
    // getTextAsGlyphsUnlocked: the tofu outline and its hole
    const adv = advance26 / 16, x0 = scaler * 0.03, y0 = 0, x1 = adv - scaler * 0.02, y1 = scaler * 0.72;
    const h0x = x0 + scaler * 0.06, h0y = y0 + scaler * 0.06, h1x = x1 - x0 - scaler * 0.06, h1y = y1 - y0 - scaler * 0.06;
    return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]], [[h0x, h0y], [h1x, h0y], [h1x, h1y], [h0x, h1y]]];
  }
  return out.filter((k) => k.length >= 3);
}

interface Laid { contours: Pt[][]; bars: [number, number, number, number][]; width: number }
/** One line laid out from x = 0 on its baseline, in mm before the text's own transform (y down): drawMarkup over the
 *  runs, each run shaped on its own (getTextAsGlyphs per markup node) with the cursor an integer in scaler units. */
function layLine(held: Held, slant: boolean, fakeBold: boolean, line: string, size: number, sizeX: number): Laid {
  const font = held.font, upem = font.unitsPerEm;
  const laid: Laid = { contours: [], bars: [], width: 0 };
  // scaleFactor = glyphSize / faceSize() × 1.4, for every run (a super/subscript is smaller through its scaler)
  const kx = sizeX * EM / FACE_SIZE, ky = size * EM / FACE_SIZE;
  const { runs: rs, overCount } = runs(line);
  const overFrom: number[] = new Array(overCount).fill(NaN), overTo: number[] = new Array(overCount).fill(NaN);
  let x = 0;
  for (const run of rs) {
    const small = run.sup || run.sub, scaler = small ? SUB_SIZE : FACE_SIZE, s26 = scaler * 16 / upem;
    const dy = run.sub ? size * SUPERSUB * SUB_DROP : run.sup ? -size * SUPERSUB * SUPER_RISE : 0;
    for (const o of run.overs) if (isNaN(overFrom[o])) overFrom[o] = x;
    const glyphs = run.text ? glyphsOf(font, run.text) : [], script = scriptOf(run.text);
    let cursor = 0;
    for (let i = 0; i < glyphs.length; i++) {
      const g = glyphs[i];
      // hb_ft: the advance and the GPOS kerning of the pair, each in 26.6 at the face size
      let adv26 = Math.round((g.advanceWidth || 0) * s26);
      if (i + 1 < glyphs.length) adv26 += Math.round(kerning(held, script, g, glyphs[i + 1]) * s26);
      for (const c of contours(held, g, scaler, slant, fakeBold, adv26)) laid.contours.push(c.map(([gx, gy]) => [x + (gx + cursor) * kx, dy - gy * ky] as Pt));
      // VECTOR2I cursor += x_advance × GLYPH_SIZE_SCALER
      cursor = Math.trunc(cursor + adv26 / 16);
    }
    // the run ends at VECTOR2I( aPosition.x + cursor.x × scaleFactor.x ): whole internal units
    x = Math.trunc(Math.round(x * 1e6) + cursor * kx * 1e6) / 1e6;
    for (const o of run.overs) overTo[o] = x;
  }
  // drawMarkup: the bar of each overbar node, a tenth of the width short at each end
  for (let o = 0; o < overCount; o++) if (!isNaN(overFrom[o])) laid.bars.push([overFrom[o] + sizeX * 0.1, -size * OVERBAR, overTo[o] - sizeX * 0.1, -size * OVERBAR]);
  laid.width = x;
  return laid;
}

export interface OutlineBlock { face: string; bold: boolean; italic: boolean; text: string; x: number; y: number; rot: number; size: number; sizeX: number; h: string; v: string; mirror: boolean; /** EDA_TEXT::GetLineSpacing */ lineSpacing?: number }
export interface OutlineText {
  /** the filled outlines, holes cut in (SHAPE_POLY_SET::Fracture), board mm */
  polys: Pt[][];
  /** overbars: pen strokes [x1, y1, x2, y2] */
  bars: [number, number, number, number][];
}

/**
 * FONT::Draw for an outline font: every line of the text as polygons in board coordinates, or null when the
 * font file is not held (the caller then falls back to the stroke font and says so).
 */
export function outlineText(b: OutlineBlock): OutlineText | null {
  const use = fontFor(b.face, b.bold, b.italic); if (!use) return null;
  // FONT::getLinePositions works in integer internal units: int interline = GetInterline( size ) × m_LineSpacing
  const NM = 1e6, sizeNm = Math.round(b.size * NM);
  const lines = b.text.split("\n"), interline = Math.trunc(sizeNm * INTERLINE * (b.lineSpacing || 1)) / NM;
  const laid = lines.map((l) => layLine(use.font, use.slant, use.bold, l, b.size, b.sizeX));
  const heightNm = Math.trunc(sizeNm * 1.17) + (lines.length - 1) * Math.round(interline * NM);
  let oyNm = sizeNm;
  if (b.v === "middle" || b.v === "center") oyNm -= Math.trunc(heightNm / 2); else if (b.v === "bottom") oyNm -= heightNm;
  const oy = oyNm / NM;
  const a = -b.rot * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a), mx = b.mirror ? -1 : 1;
  const P = (lx: number, ly: number): Pt => { const X = lx * mx; return [b.x + X * c - ly * sn, b.y + X * sn + ly * c]; };
  const flat: Pt[][] = []; const bars: [number, number, number, number][] = [];
  laid.forEach((l, i) => {
    const wNm = Math.round(l.width * NM), ox = (b.h === "center" ? -Math.trunc(wNm / 2) : b.h === "right" ? -wNm : 0) / NM, y0 = oy + i * interline;
    for (const k of l.contours) flat.push(k.map(([px, py]) => P(ox + px, y0 + py)));
    for (const [x1, y1, x2, y2] of l.bars) { const p = P(ox + x1, y0 + y1), q = P(ox + x2, y0 + y2); bars.push([p[0], p[1], q[0], q[1]]); }
  });
  if (!flat.length && !bars.length) return { polys: [], bars };
  // a glyph's contours fill by winding; glyphs that touch (a script face) become one shape, as on the board
  const merged = union(flat);
  return { polys: merged.length > 1 ? fracture(merged) : merged, bars };
}
