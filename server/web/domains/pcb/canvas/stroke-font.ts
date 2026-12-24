// KiCad's stroke font (Newstroke) for the canvas painter: glyph decoding, markup layout and drawing.
//
// This is a port of common/font/stroke_font.cpp (glyph table, advance widths, sub/superscript,
// italic tilt), common/font/font.cpp (markup runs, overbar, the getLinePositions alignment fudges)
// and common/markup_parser.cpp (~{overbar}, _{subscript}, ^{superscript}).  A line is laid out once
// in "unit" space — glyph size 1, baseline at y = 0, Y down — and cached; drawing scales it by the
// text size, so the pen is the only thing that depends on the item.
import { NEWSTROKE_RANGES } from "./newstroke-data";
import { onStrokeFontExt, requestStrokeFontExt, strokeFontExt } from "./newstroke-ext-hook";

const STROKE_FONT_SCALE = 1 / 21;      // stroke_font.cpp
const FONT_OFFSET = -8;
export const ITALIC_TILT = 1 / 8;      // include/font/font.h
const INTER_CHAR = 0.2;
const SUPER_SUB_SIZE_MULTIPLIER = 0.8, SUPER_HEIGHT_OFFSET = 0.35, SUB_HEIGHT_OFFSET = 0.15;
const TAB_WIDTH = 4;
export const OVERBAR_HEIGHT = 1.23;    // font_metrics.h m_OverbarHeight
/** KIFONT::METRICS in use: a schematic takes m_OverbarHeight from Schematic Setup > Formatting (overbar_offset_ratio). */
export const fontMetrics = { overbarHeight: OVERBAR_HEIGHT };
/** Use these metrics for the next layouts (render() sets the document's own before painting). */
export function setOverbarHeight(h: number): void { if (h > 0 && isFinite(h) && h !== fontMetrics.overbarHeight) fontMetrics.overbarHeight = h; }
const R = "R".charCodeAt(0);

export interface StrokeGlyph {
  /** advance width in units of the glyph size */
  adv: number;
  /** pen-down runs: flat x, y pairs in units of the glyph size (baseline 0, Y down) */
  strokes: number[][];
}

const GLYPHS = new Map<number, StrokeGlyph | null>();

function decode(code: string): StrokeGlyph {
  const startX = (code.charCodeAt(0) - R) * STROKE_FONT_SCALE, endX = (code.charCodeAt(1) - R) * STROKE_FONT_SCALE;
  const strokes: number[][] = []; let cur: number[] | null = null;
  for (let i = 2; i + 1 < code.length; i += 2) {
    const a = code.charCodeAt(i), b = code.charCodeAt(i + 1);
    if (a === 32 && b === R) { cur = null; continue; }   // " R": raise the pen
    if (!cur) { cur = []; strokes.push(cur); }
    cur.push((a - R) * STROKE_FONT_SCALE - startX, (b - R + FONT_OFFSET) * STROKE_FONT_SCALE);
  }
  return { adv: endX - startX, strokes };
}

/** The last code point of KiCad's table (newstroke_font[] holds U+0020..U+FFEE, STROKE_FONT::loadNewStrokeFont). */
export const NEWSTROKE_LAST = 0xffee;
const inBase = (cp: number): boolean => NEWSTROKE_RANGES.some(([a, b]) => cp >= a && cp <= b);
/** Lookups of a code point the extension table holds made before it arrived (geom.ts lays such text out again). */
let extMisses = 0;
export function strokeExtMisses(): number { return extMisses; }

/** The code string of a code point from the extension table (newstroke-ext-data.ts): its run's glyph, else the box. */
function extCode(cp: number): string | null {
  const ext = strokeFontExt();
  if (!ext) return null;
  if (cp < ext.first || cp > ext.last) return null;
  for (const [a, gs] of ext.runs) if (cp >= a && cp < a + gs.length) return gs[cp - a];
  return ext.box;
}

/**
 * The glyph of a code point, or null when the font has none (KiCad then draws '?').  A code point of the table
 * outside the base ranges comes from the extension table (static/dist/newstroke-ext.js): until it is on the page the
 * lookup asks for it and answers null without caching, and once it arrives every cached glyph and line is dropped.
 */
export function strokeGlyph(cp: number): StrokeGlyph | null {
  let g = GLYPHS.get(cp);
  if (g !== undefined) return g;
  g = null;
  if (inBase(cp)) {
    for (const [a, b, table] of NEWSTROKE_RANGES) if (cp >= a && cp <= b) { const code = table[cp - a]; if (code && code.length >= 2) g = decode(code); break; }
  } else if (cp >= 0x20 && cp <= NEWSTROKE_LAST) {
    const code = extCode(cp);
    if (code === null) { extMisses++; requestStrokeFontExt(); return null; }
    if (code.length >= 2) g = decode(code);
  }
  GLYPHS.set(cp, g);
  return g;
}

const QUESTION = "?".codePointAt(0) as number;
const glyphOrQuestion = (cp: number): StrokeGlyph => strokeGlyph(cp) || (strokeGlyph(QUESTION) as StrokeGlyph);

// ---------------------------------------------------------------- markup
export interface MarkupNode { kind: "" | "~" | "_" | "^"; text: string; children: MarkupNode[] }

/**
 * KiCad text markup: ~{…} overbar, _{…} subscript, ^{…} superscript, nestable.  A marker that is
 * never closed is literal text, as in MARKUP_PARSER.  The root's children are the line's runs.
 */
export function parseStrokeMarkup(s: string): MarkupNode {
  const root: MarkupNode = { kind: "", text: "", children: [] };
  if (s.indexOf("{") < 0) { if (s) root.children.push({ kind: "", text: s, children: [] }); return root; }
  // find the matching close brace for the group opened at `open` (index of '{'), or -1; inside a group an escape
  // sequence "{identifier}" is one piece (markup_parser.h anyStringWithinBraces), so `_{a{b}c}` and `~{${VAR}}` hold
  const closeOf = (open: number): number => {
    let depth = 0;
    for (let i = open; i < s.length; i++) {
      const c = s[i];
      if (c === "{" && i > 0 && (s[i - 1] === "~" || s[i - 1] === "_" || s[i - 1] === "^" || i === open)) depth++;
      else if (c === "{") { const m = /^\{[A-Za-z_][A-Za-z0-9_]*\}/.exec(s.slice(i, i + 256)); if (m) i += m[0].length - 1; }
      else if (c === "}") { depth--; if (depth === 0) return i; }
    }
    return -1;
  };
  const walk = (from: number, to: number, into: MarkupNode) => {
    let buf = "";
    const flush = () => { if (buf) { into.children.push({ kind: "", text: buf, children: [] }); buf = ""; } };
    for (let i = from; i < to; i++) {
      const c = s[i];
      if ((c === "~" || c === "_" || c === "^") && s[i + 1] === "{") {
        const end = closeOf(i + 1);
        if (end > 0 && end < to) {
          flush();
          const node: MarkupNode = { kind: c, text: "", children: [] };
          walk(i + 2, end, node); into.children.push(node); i = end; continue;
        }
      }
      buf += c;
    }
    flush();
  };
  walk(0, s.length, root);
  return root;
}

// ---------------------------------------------------------------- layout
export interface StrokeLine {
  /** pen-down runs in unit space (glyph size 1, baseline y = 0, Y down, x from the line start) */
  strokes: number[][];
  /** KiCad's bounding-box width of the line in units of the glyph width: cursor − INTER_CHAR */
  width: number;
  /** where the cursor ends, in the same units: what FONT::getLinePositions centres and right-aligns a line by (boundingBoxSingleLine returns it, trailing gap included) */
  advance: number;
  /** cached Path2D of `strokes` (browser only) */
  path: Path2D | null;
  /** the same, one Path2D per pen-down run (browser only) */
  runs?: Path2D[] | null;
}

const LINES = new Map<string, StrokeLine>();
const LINE_CACHE_MAX = 6000;
// the extension table arrived: what was laid out with '?' in place of its glyphs is laid out again
onStrokeFontExt(() => { GLYPHS.clear(); LINES.clear(); });

function layout(text: string, italic: boolean): StrokeLine {
  const strokes: number[][] = []; const tilt = italic ? ITALIC_TILT : 0;
  let cursor = 0;
  // FONT::drawMarkup → STROKE_FONT::GetTextAsGlyphs for one run
  const run = (str: string, sub: boolean, sup: boolean) => {
    const k = sub || sup ? SUPER_SUB_SIZE_MULTIPLIER : 1;
    const dy = sub ? k * SUB_HEIGHT_OFFSET : sup ? -k * SUPER_HEIGHT_OFFSET : 0;
    const x0 = cursor; let count = 0;
    const space = (strokeGlyph(32) as StrokeGlyph).adv;
    for (const ch of str) {
      const cp = ch.codePointAt(0) as number;
      if (cp === 9) {
        // tabs lock to the next 4th column (in base widths)
        count = (Math.floor(count / TAB_WIDTH) + 1) * TAB_WIDTH - 1;
        let nc = x0 + count + space;
        while (nc <= cursor) { count += TAB_WIDTH; nc += TAB_WIDTH; }
        cursor = nc;
      } else if (cp === 32) cursor += k * space;
      else {
        const g = cp < 32 ? glyphOrQuestion(QUESTION) : glyphOrQuestion(cp);
        for (const st of g.strokes) {
          const o: number[] = [];
          for (let i = 0; i < st.length; i += 2) { const y = st[i + 1] * k; o.push(st[i] * k - y * tilt + cursor, y + dy); }
          strokes.push(o);
        }
        cursor += g.adv * k;
      }
      count++;
    }
  };
  const node = (n: MarkupNode, sub: boolean, sup: boolean) => {
    const start = cursor;
    const s2 = sub || n.kind === "_", p2 = sup || n.kind === "^";
    if (n.text) run(n.text, s2, p2);
    for (const c of n.children) node(c, s2, p2);
    if (n.kind === "~") strokes.push([start + 0.1, -fontMetrics.overbarHeight, cursor - 0.1, -fontMetrics.overbarHeight]);   // bar trimmed by 0.1 × size each end
  };
  node(parseStrokeMarkup(text), false, false);
  return { strokes, width: Math.max(0, cursor - INTER_CHAR), advance: cursor, path: null };
}

/** One line of text laid out in unit space (cached). */
export function strokeLine(text: string, italic?: boolean): StrokeLine {
  const key = (italic ? "i" : "n") + (fontMetrics.overbarHeight === OVERBAR_HEIGHT ? "" : fontMetrics.overbarHeight + "|") + text;
  let l = LINES.get(key);
  if (!l) { if (LINES.size >= LINE_CACHE_MAX) LINES.clear(); l = layout(text, !!italic); LINES.set(key, l); }
  return l;
}

/** KiCad's line width (bounding box, no pen) of a marked-up string, in units of the glyph width. */
export function strokeLineWidth(text: string, italic?: boolean): number { return text ? strokeLine(text, italic).width : 0; }

/** Advance width of one character in units of the glyph size ('?' for glyphs the font lacks). */
export function strokeAdvance(ch: string): number { const cp = ch.codePointAt(0) as number; return cp < 32 ? 0 : glyphOrQuestion(cp).adv; }

// ---------------------------------------------------------------- drawing
/** The 2D-context surface the stroke painter needs (a CanvasRenderingContext2D or a recording stub). */
export interface StrokeCtx {
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  beginPath(): void; moveTo(x: number, y: number): void; lineTo(x: number, y: number): void;
  stroke(path?: Path2D): void;
  lineWidth: number; lineCap: string; lineJoin: string; strokeStyle: unknown;
}

export interface StrokeTextSpec {
  x: number; y: number; text: string;
  /** glyph height (KiCad's text size Y) and width (size X; defaults to the height), document units */
  size: number; sizeX?: number;
  /** degrees, counter-clockwise positive (KiCad's text angle) */
  rot?: number; mirror?: boolean;
  h: string; v: string;
  /** pen width, document units */
  pen: number; italic?: boolean;
  /** the width the line is placed with, when it is not the pen (a knockout text: its stored width) */
  layoutPen?: number;
  /** extra offset down the text's own Y axis, document units (line n of a multi-line run) */
  dy?: number;
}

const HAS_PATH2D = typeof Path2D !== "undefined";
/** Strokes of one colour that overlap look the same drawn one by one only when nothing shows through them. */
function opaque(ctx: StrokeCtx, color: unknown): boolean {
  if ((ctx as unknown as { globalAlpha?: number }).globalAlpha !== 1 || typeof color !== "string") return false;
  const c = color.charCodeAt(0);
  if (c === 35) return color.length === 7 || color.length === 4;   // #rrggbb, #rgb
  return /^rgba?\([^)]*\)$/.test(color) && (color.split(",").length < 4 || /,\s*1(\.0*)?\s*\)$/.test(color));
}

/** FONT::getLinePositions: where the baseline start sits relative to the anchor, in unit space. */
export function strokeOrigin(width: number, h: string, v: string, penX: number, penY: number): [number, number] {
  const fx = penX / 1.52;                               // "fudge factors to match 6.0 positioning"
  const x = h === "left" ? fx : h === "right" ? -(width + fx) : -width / 2;
  const y = 1 - penY * 0.052 - (v === "top" ? 0 : v === "bottom" ? 1.17 : 1.17 / 2);
  return [x, y];
}

/**
 * Stroke one line of text.  `base` is the document → device matrix [a, 0, 0, d, e, f] (a < 0 for the
 * flipped board view); the text's own frame (anchor, angle, mirror, glyph size) is composed with it
 * into one setTransform, the cached unit path is stroked with the pen divided by the glyph height,
 * and the context is left on `base`.  minPen is the thinnest pen to draw (one device pixel, document units).
 */
export function drawStrokeText(ctx: StrokeCtx, base: number[], t: StrokeTextSpec, color: unknown, minPen: number): void {
  if (!t.text) return;
  const line = strokeLine(t.text, t.italic);
  const sy = t.size, sx = t.sizeX && t.sizeX > 0 ? t.sizeX : t.size;
  const pen = Math.max(t.pen, minPen);
  const lay = t.layoutPen !== undefined ? t.layoutPen : t.pen; const o = strokeOrigin(line.advance, t.h, t.v, lay / sx, lay / sy);
  const ox = o[0], oy = o[1] + (t.dy || 0) / sy;
  const a = -(t.rot || 0) * Math.PI / 180, c = Math.cos(a), sn = Math.sin(a), mx = t.mirror ? -1 : 1;
  // device = base · T(x, y) · Rot(a) · MirrorX · Scale(sx, sy) · T(ox, oy)
  // (base may turn as well as scale: the board view's rotation)
  const m0 = (base[0] * c + base[2] * sn) * mx * sx, m1 = (base[1] * c + base[3] * sn) * mx * sx, m2 = (base[2] * c - base[0] * sn) * sy, m3 = (base[3] * c - base[1] * sn) * sy;
  const e = base[0] * t.x + base[2] * t.y + base[4], f = base[1] * t.x + base[3] * t.y + base[5];
  ctx.strokeStyle = color; ctx.lineCap = "round"; ctx.lineJoin = "round";
  if (Math.abs(sx - sy) < 1e-9) {
    ctx.setTransform(m0, m1, m2, m3, e + m0 * ox + m2 * oy, f + m1 * ox + m3 * oy);
    ctx.lineWidth = pen / sy;
    if (HAS_PATH2D && !(ctx as unknown as { __plot?: boolean }).__plot) {
      if (opaque(ctx, color)) {
        // one stroke per pen-down run: Skia rasters many short paths faster than one long one (about a fifth less time
        // on a sheet of notes).  Where two runs of the line cross, an edge pixel takes both runs' coverage instead of
        // their union's, which only shows through a translucent pen, so a translucent one keeps the single path.
        let runs = line.runs;
        if (!runs) { runs = line.runs = line.strokes.map((st) => { const p = new Path2D(); p.moveTo(st[0], st[1]); for (let i = 2; i < st.length; i += 2) p.lineTo(st[i], st[i + 1]); return p; }); }
        for (let i = 0; i < runs.length; i++) ctx.stroke(runs[i]);
      } else {
        if (!line.path) { const p = new Path2D(); for (const st of line.strokes) { p.moveTo(st[0], st[1]); for (let i = 2; i < st.length; i += 2) p.lineTo(st[i], st[i + 1]); } line.path = p; }
        ctx.stroke(line.path);
      }
    } else {
      ctx.beginPath();
      for (const st of line.strokes) { ctx.moveTo(st[0], st[1]); for (let i = 2; i < st.length; i += 2) ctx.lineTo(st[i], st[i + 1]); }
      ctx.stroke();
    }
  } else {
    // unequal glyph width / height: build the path in the scaled frame, stroke it in the unscaled one so the pen stays round
    ctx.setTransform(m0, m1, m2, m3, e + m0 * ox + m2 * oy, f + m1 * ox + m3 * oy);
    ctx.beginPath();
    for (const st of line.strokes) { ctx.moveTo(st[0], st[1]); for (let i = 2; i < st.length; i += 2) ctx.lineTo(st[i], st[i + 1]); }
    ctx.setTransform(base[0], base[1], base[2], base[3], base[4], base[5]);
    ctx.lineWidth = pen;
    ctx.stroke();
  }
  ctx.setTransform(base[0], base[1], base[2], base[3], base[4], base[5]);
}

/** A markup node's source text again ("~{A_{1}}"). */
const markupSource = (n: MarkupNode): string => (n.kind ? n.kind + "{" + n.text + n.children.map(markupSource).join("") + "}" : n.text);
/**
 * FONT::wordbreakMarkup (common/font/font.cpp:496-617, 638-649): the words of one line with their advance widths.  A
 * marked-up run (~{…}, _{…}, ^{…}) is one word whatever spaces it holds; plain text is split after each space
 * (wxStringTokenizer with wxTOKEN_RET_DELIMS, measured without the trailing space); a run glued to the word before it
 * (that word does not end in a space) joins that word.
 */
function wordbreakMarkup(line: string, sizeX: number, italic?: boolean): [string, number][] {
  const adv = (t: string): number => (t ? strokeLine(t, italic).advance * sizeX : 0);
  const runs: [string, number][] = [];
  for (const c of parseStrokeMarkup(line).children) {
    if (c.kind) { const w = markupSource(c); runs.push([w, adv(w)]); continue; }
    let tok = "";
    const push = (t: string): void => { const chars = t.replace(/\s+$/, ""); runs.push([t, adv(chars || t)]); };
    for (const ch of c.text) { tok += ch; if (ch === " ") { push(tok); tok = ""; } }
    if (tok) push(tok);
  }
  const words: [string, number][] = [];
  for (const [run, w] of runs) {
    if (words.length && !words[words.length - 1][0].endsWith(" ")) { words[words.length - 1][0] += run; words[words.length - 1][1] += w; }
    else words.push([run, w]);
  }
  return words;
}

/**
 * FONT::LinebreakText (common/font/font.cpp:619-713): word-wrap a (possibly multi-line) string to a column.  A line
 * breaks before the word that would pass `colWidth − thickness` when spaces precede it, and the spaces at the break
 * are dropped; a single word wider than the column is left whole; markup runs are never split.
 */
export function linebreakText(text: string, colWidth: number, sizeX: number, thickness: number, italic?: boolean): string {
  if (!(colWidth > 0) || !text) return text;
  const spaceWidth = strokeLine(" ", italic).advance * sizeX;
  const out: string[] = [];
  for (const src of text.split("\n")) {
    let line = "", lineWidth = 0, pending = "", bury = false;
    for (const [word, wordWidth] of wordbreakMarkup(src, sizeX, italic)) {
      let pendingWidth = pending.length * spaceWidth;
      if (lineWidth + pendingWidth + wordWidth > colWidth - thickness && pending.length > 0) {
        line += "\n"; lineWidth = 0; pending = ""; pendingWidth = 0; bury = true;
      }
      if (word === " ") { pending += word; continue; }
      if (bury) bury = false;
      else { line += pending; lineWidth += pendingWidth; }
      if (word.endsWith(" ")) { line += word.slice(0, -1); pending = " "; }
      else { line += word; pending = ""; }
      lineWidth += wordWidth;
    }
    out.push(line);
  }
  return out.join("\n");
}
