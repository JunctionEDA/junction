// rescue-symbols-logic.ts — Tools > Rescue Symbols... (SCH_EDITOR_CONTROL::RescueSymbols → RescueSymbolLibTableProject,
// eeschema/project_rescue.cpp) as plain functions over parsed nodes (no DOM), so the node tests can run them;
// editor/rescue-symbols.ts is DIALOG_RESCUE_EACH and the writes.
//
//   RESCUE_SYMBOL_LIB_TABLE_CANDIDATE::FindRescues: the schematic's symbols grouped by LIB_ID (getSymbols sorts them);
//   per group the cache library's symbol (the project's "<project>-cache.lib", a legacy .lib: findSymbol by the id's
//   Format(), then by "<nickname>-<item>") and the library table's symbol (its root symbol when it is derived).  A
//   group whose item name holds no illegal LIB_ID character is left alone when both exist and their pins do not
//   conflict (PinsConflictWith numbers, names, types, orientations), or when only the library has it; a group found
//   nowhere is left alone too.  Each candidate renames the symbol to "<project>-rescue:<item>-<nickname>".
//   The cache library is read by a port of SCH_IO_KICAD_LEGACY_LIB_CACHE's reader (Load / LoadPart / loadField /
//   loadDrawEntries / loadArc / loadCircle / loadText / loadRect / loadPin / loadPolyLine / loadBezier /
//   loadFootprintFilters / loadAliases / loadDocs), producing the s-expression symbols SCH_IO_KICAD_SEXPR writes.
import { symbolInstanceRef } from "./panels/search-model";
import { compareLibIds, splitLibId } from "./export-symbols-logic";
import { projectSymbol } from "../library/lib-lookup";
import { embedSymbol } from "../library/core";
import { convertToNewOverbarNotation } from "../canvas/text";
import { escapeLibId, unescapeLibId, fmt, parseLibrary, serializeLibrary, NEW_LIBRARY_TEXT, q } from "../symedit/model";
import { openCleanUp, sheetChanges } from "./sch-open-cleanup";
export { setPointQueries } from "./sch-open-cleanup";
import { DEFAULT_BOX_SETTINGS, itemTreeKey, type BoxSettings, type KeyContext } from "./sch-item-box";
import { KICAD_T, appendSymbolsPass, loadedScreenTree, removeSymbolsPass, stdSort, type Box, type EERTree, type ScreenEntry } from "./sch-rtree";

type N = SNode;
const K = (): KiCadCanvasApi => (globalThis as unknown as { KiCadCanvas: KiCadCanvasApi }).KiCadCanvas;
const str = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

// ---------------------------------------------------------------- the legacy symbol library reader
/** SCH_PARSE_ERROR: what the reader stops on (the line number counts from 1). */
export class LegacyLibError extends Error { constructor(msg: string, public line: number) { super(`${msg} at line ${line}`); } }

/** One line under a cursor: the legacy helpers parseInt / parseChar / parseQuotedString / parseUnquotedString. */
class Cursor {
  constructor(public s: string, public pos: number, private lineNo: number) {}
  err(msg: string): never { throw new LegacyLibError(msg, this.lineNo); }
  ws(): void { while (this.pos < this.s.length && /\s/.test(this.s[this.pos])) this.pos++; }
  eol(): boolean { return this.pos >= this.s.length || this.s[this.pos] === "\r" || this.s[this.pos] === "\n"; }
  /** *line != 0: something left on the line */
  more(): boolean { return this.pos < this.s.length; }
  peek(): string { return this.s[this.pos] || ""; }
  /** parseInt: strtol, then the white space after it */
  int(): number {
    const m = /^\s*([+-]?\d+)/.exec(this.s.slice(this.pos));
    if (!m) this.err("expecting integer value");
    this.pos += m[0].length; this.ws();
    return parseInt(m[1], 10);
  }
  /** parseChar: one character followed by white space or the end of the line */
  char(): string {
    this.ws();
    if (!this.more()) this.err("unexpected end of line");
    const c = this.s[this.pos++];
    if (this.more() && !/\s/.test(this.s[this.pos])) this.err("expecting single character token");
    this.ws();
    return c;
  }
  /** parseQuotedString: the text between the quotes, a backslash taking the next character as it is */
  quoted(canBeEmpty = false): string {
    this.ws();
    if (!this.more()) { if (canBeEmpty) return ""; this.err("unexpected end of line"); }
    if (this.s[this.pos] !== '"') this.err("expecting opening quote");
    this.pos++;
    let out = "";
    while (this.pos < this.s.length) {
      const c = this.s[this.pos];
      if (c === "\\") { this.pos++; if (this.pos >= this.s.length) this.err("unexpected end of line"); out += this.s[this.pos++]; continue; }
      if (c === '"') break;
      out += c; this.pos++;
    }
    if (this.s[this.pos] !== '"') this.err("expecting closing quote");
    this.pos++;
    if (!out && !canBeEmpty) this.err("expected quoted string");
    this.ws();
    return out;
  }
  /** parseUnquotedString */
  unquoted(canBeEmpty = false): string {
    this.ws();
    let out = "";
    while (this.pos < this.s.length && !/\s/.test(this.s[this.pos])) out += this.s[this.pos++];
    if (!out && !canBeEmpty) this.err("expected unquoted string");
    this.ws();
    return out;
  }
  /** strCompare: the token at the cursor (then white space), advancing past it when it matches */
  word(w: string): boolean {
    this.ws();
    if (!this.s.startsWith(w, this.pos)) return false;
    const after = this.s[this.pos + w.length];
    if (after !== undefined && !/\s/.test(after)) return false;
    this.pos += w.length; this.ws();
    return true;
  }
}

/** schIUScale.MilsToIU: a legacy mil value in internal units (100 nm). */
const IU = (mils: number): number => mils * 254;
/** A position or size in internal units as the s-expression writer formats it (FormatInternalUnits, mm). */
const mm = (iu: number): string => fmt(iu / 10000);
const LIB_VERSION = (major: number, minor: number): number => major * 100 + minor;

interface LField { id: number; name: string; text: string; x: number; y: number; size: number; vertical: boolean; visible: boolean; h: string; v: string; italic: boolean; bold: boolean }
interface LItem { unit: number; body: number; sexpr: string; pin?: boolean; order: number }
export interface LSymbol {
  name: string; pinNameOffset: number; showNumbers: boolean; showNames: boolean; unitCount: number; locked: boolean; power: boolean;
  fields: LField[]; items: LItem[]; fpFilters: string[]; description: string; keywords: string;
  /** an ALIAS: the root symbol it derives from and its own mandatory fields */
  parent?: LSymbol;
}

function newField(id: number, name: string): LField { return { id, name, text: "", x: 0, y: 0, size: IU(50), vertical: false, visible: true, h: "C", v: "C", italic: false, bold: false }; }
const MANDATORY = ["Reference", "Value", "Footprint", "Datasheet", "Description"];

/** FILL_T as the writer names it (SCH_IO_KICAD_SEXPR_UTILS fillType). */
function fillOf(c: Cursor): string {
  if (!c.more()) return "none";
  switch (c.char()) {
    case "F": return "outline";
    case "f": return "background";
    case "N": return "none";
    default: return c.err("invalid fill type, expected f, F, or N");
  }
}
const strokeFill = (width: number, fill: string): string => ` (stroke (width ${mm(width)}) (type solid)) (fill (type ${fill}))`;

/** EDA_ANGLE in tenths kept in [0, 3600) (NORMALIZE_ANGLE_POS). */
const normPos = (a: number): number => { while (a < 0) a += 3600; while (a >= 3600) a -= 3600; return a; };
const kiRound = (v: number): number => (v < 0 ? -Math.round(-v) : Math.round(v));
/** MapAnglesV6: the 6.0 reader's arc angle mapping; true when start and end are to be swapped. */
function mapAnglesV6(a: { a1: number; a2: number }): boolean {
  const rad = (d: number): number => (d * Math.PI) / 1800;
  const delta = a.a2 - a.a1; let swap = false;
  if (delta >= 1800) { a.a1 -= 1; a.a2 += 1; }
  a.a1 = kiRound((Math.atan2(-Math.sin(rad(a.a1)), Math.cos(rad(a.a1))) * 1800) / Math.PI);
  a.a2 = kiRound((Math.atan2(-Math.sin(rad(a.a2)), Math.cos(rad(a.a2))) * 1800) / Math.PI);
  a.a1 = normPos(a.a1); a.a2 = normPos(a.a2);
  if (a.a2 < a.a1) a.a2 += 3600;
  if (a.a2 - a.a1 > 1800) {
    const t = a.a1; a.a1 = a.a2; a.a2 = t;
    a.a1 = normPos(a.a1); a.a2 = normPos(a.a2);
    if (a.a2 < a.a1) a.a2 += 3600;
    swap = true;
  }
  if (delta >= 1800) { a.a1 += 1; a.a2 -= 1; }
  return swap;
}
/** RotatePoint( p, angle in tenths ) about the origin (internal coordinates, Y down), rounded like VECTOR2I's. */
function rotate(x: number, y: number, tenths: number): [number, number] {
  const t = normPos(tenths);
  if (t === 0) return [x, y];
  if (t === 900) return [y, -x];
  if (t === 1800) return [-x, -y];
  if (t === 2700) return [-y, x];
  const r = (t * Math.PI) / 1800, s = Math.sin(r), c = Math.cos(r);
  return [kiRound(x * c + y * s), kiRound(y * c - x * s)];
}

function loadArc(c: Cursor): Omit<LItem, "order"> {
  const cx = IU(c.int()), cy = -IU(c.int());
  const radius = IU(c.int());
  const ang = { a1: normPos(c.int()), a2: normPos(c.int()) };
  const unit = c.int(), body = c.int(), width = IU(c.int());
  const fill = c.more() ? fillOf(c) : "none";
  let sx: number, sy: number, ex: number, ey: number;
  if (c.more()) { sx = IU(c.int()); sy = -IU(c.int()); ex = IU(c.int()); ey = -IU(c.int()); }
  else {
    const s = rotate(radius, 0, ang.a1), e = rotate(radius, 0, ang.a2);
    sx = s[0] + cx; sy = s[1] + cy; ex = e[0] + cx; ey = e[1] + cy;
  }
  if (mapAnglesV6(ang)) { [sx, sy, ex, ey] = [ex, ey, sx, sy]; }
  // SetArcGeometry( start, GetArcMid(), end ): the mid point half way along the arc (CalcArcAngles, RotatePoint)
  let as = (Math.atan2(sy - cy, sx - cx) * 180) / Math.PI, ae = (Math.atan2(ey - cy, ex - cx) * 180) / Math.PI;
  if (ae === as) ae = as + 360;
  while (ae < as) ae += 360;
  const half = ((ae - as) / 2) * 10;
  const m = rotate(sx - cx, sy - cy, -half);
  const mx = m[0] + cx, my = m[1] + cy;
  return { unit, body, sexpr: `(arc (start ${mm(sx)} ${mm(-sy)}) (mid ${mm(mx)} ${mm(-my)}) (end ${mm(ex)} ${mm(-ey)})${strokeFill(width, fill)})` };
}
function loadCircle(c: Cursor): Omit<LItem, "order"> {
  const x = IU(c.int()), y = -IU(c.int()), r = IU(c.int());
  const unit = c.int(), body = c.int(), width = IU(c.int());
  const fill = c.more() ? fillOf(c) : "none";
  return { unit, body, sexpr: `(circle (center ${mm(x)} ${mm(-y)}) (radius ${mm(r)})${strokeFill(width, fill)})` };
}
function loadRect(c: Cursor): Omit<LItem, "order"> {
  const x = IU(c.int()), y = -IU(c.int()), ex = IU(c.int()), ey = -IU(c.int());
  const unit = c.int(), body = c.int(), width = IU(c.int());
  const fill = c.more() ? fillOf(c) : "none";
  return { unit, body, sexpr: `(rectangle (start ${mm(x)} ${mm(-y)}) (end ${mm(ex)} ${mm(-ey)})${strokeFill(width, fill)})` };
}
function loadPolyLine(c: Cursor): Omit<LItem, "order"> {
  const points = c.int(), unit = c.int(), body = c.int(), width = IU(c.int());
  const pts: string[] = [];
  for (let i = 0; i < points; i++) { const x = IU(c.int()), y = -IU(c.int()); pts.push(`(xy ${mm(x)} ${mm(-y)})`); }
  const fill = c.more() ? fillOf(c) : "none";
  return { unit, body, sexpr: `(polyline (pts ${pts.join(" ")})${strokeFill(width, fill)})` };
}
function loadBezier(c: Cursor): Omit<LItem, "order"> {
  const points = c.int();
  if (points !== 4) c.err("Invalid Bezier curve definition");
  const unit = c.int(), body = c.int(), width = IU(c.int());
  const pts: string[] = [];
  for (let i = 0; i < 4; i++) { const x = IU(c.int()), y = -IU(c.int()); pts.push(`(xy ${mm(x)} ${mm(-y)})`); }
  const fill = c.more() ? fillOf(c) : "none";
  return { unit, body, sexpr: `(bezier (pts ${pts.join(" ")})${strokeFill(width, fill)})` };
}
const effects = (size: number, italic: boolean, bold: boolean, h: string, v: string): string => {
  let s = `(effects (font (size ${mm(size)} ${mm(size)})${italic ? " (italic yes)" : ""}${bold ? " (bold yes)" : ""})`;
  const j: string[] = [];
  if (h === "L") j.push("left"); else if (h === "R") j.push("right");
  if (v === "T") j.push("top"); else if (v === "B") j.push("bottom");
  return s + (j.length ? ` (justify ${j.join(" ")})` : "") + ")";
};
function loadText(c: Cursor, major: number, minor: number, sym: LSymbol): Omit<LItem, "order"> | null {
  const angle = c.int();
  const x = IU(c.int()), y = -IU(c.int());
  const size = IU(c.int());
  const visible = !c.int();
  const unit = c.int(), body = c.int();
  let text: string;
  if (c.peek() === '"') text = convertToNewOverbarNotation(c.quoted(true));
  else text = c.unquoted().replace(/~/g, " ");
  if (text) text = text.replace(/''/g, '"');
  let italic = false, bold = false, h = "C", v = "C";
  if (LIB_VERSION(major, minor) > 0 && LIB_VERSION(major, minor) > LIB_VERSION(2, 0) && !c.eol()) {
    if (c.word("Italic")) italic = true;
    else if (!c.word("Normal")) c.err("invalid eda_text stype, expected 'Normal' or 'Italic'");
    if (c.int() > 0) bold = true;
    if (!c.eol()) {
      h = c.char(); if (!"LCR".includes(h)) c.err("invalid horizontal eda_text justication; expected L, C, or R");
      v = c.char(); if (!"TCB".includes(v)) c.err("invalid vertical eda_text justication; expected T, C, or B");
    }
  }
  if (!visible) {
    // an invisible text is read as a user field (SCH_FIELD( nullptr, FIELD_T::USER )) whose text is never set
    const f = newField(-1, ""); f.x = x; f.y = y; f.size = size; f.visible = false; f.vertical = normPos(angle) === 900 || normPos(angle) === 2700;
    f.italic = italic; f.bold = bold; f.h = h; f.v = v;
    sym.fields.push(f);
    return null;
  }
  return { unit, body, sexpr: `(text ${q(text)} (at ${mm(x)} ${mm(-y)} ${angle}) ${effects(size, italic, bold, h, v)})` };
}
const PIN_TYPES: Record<string, string> = { I: "input", O: "output", B: "bidirectional", T: "tri_state", P: "passive", U: "unspecified", W: "power_in", w: "power_out", C: "open_collector", E: "open_emitter", N: "no_connect" };
const ORIENT: Record<string, number> = { U: 90, D: 270, L: 180, R: 0 };
function loadPin(rest: string, lineNo: number): Omit<LItem, "order"> {
  const err = (m: string): never => { throw new LegacyLibError(m, lineNo); };
  const t = rest.split(/[ \t\r\n]+/).filter((s) => s);
  if (t.length < 11) err("invalid pin definition");
  const int = (s: string, what: string): number => { if (!/^[+-]?\d+$/.test(s)) err("invalid pin " + what); return parseInt(s, 10); };
  const name = t[0], number = t[1];
  const x = IU(int(t[2], "X coordinate")), y = -IU(int(t[3], "Y coordinate")), length = IU(int(t[4], "length"));
  if (t[5].length > 1) err("invalid pin orientation");
  const orient = ORIENT[t[5]] !== undefined ? ORIENT[t[5]] : 0;
  const numSize = IU(int(t[6], "number text size")), nameSize = IU(int(t[7], "name text size"));
  const unit = int(t[8], "unit"), body = int(t[9], "body style");
  if (t[10].length !== 1) err("invalid pin type");
  const type = PIN_TYPES[t[10]]; if (!type) err("unknown pin type");
  let shape = "line", hidden = false;
  if (t.length > 11) {
    const INVERTED = 1, CLOCK = 2, LOWLEVEL_IN = 4, LOWLEVEL_OUT = 8, FALLING_EDGE = 16, NONLOGIC = 32;
    let flags = 0;
    for (let j = t[11].length; j > 0;) {
      switch (t[11][--j]) {
        case "~": break;
        case "N": hidden = true; break;
        case "I": flags |= INVERTED; break;
        case "C": flags |= CLOCK; break;
        case "L": flags |= LOWLEVEL_IN; break;
        case "V": flags |= LOWLEVEL_OUT; break;
        case "F": flags |= FALLING_EDGE; break;
        case "X": flags |= NONLOGIC; break;
        default: err("invalid pin attribut");
      }
    }
    const SHAPES: Record<number, string> = { 0: "line", [INVERTED]: "inverted", [CLOCK]: "clock", [INVERTED | CLOCK]: "inverted_clock", [LOWLEVEL_IN]: "input_low",
      [LOWLEVEL_IN | CLOCK]: "clock_low", [LOWLEVEL_OUT]: "output_low", [FALLING_EDGE]: "edge_clock_high", [NONLOGIC]: "non_logic" };
    if (SHAPES[flags] === undefined) err("pin attributes do not define a valid pin shape");
    shape = SHAPES[flags];
  }
  const nm = convertToNewOverbarNotation(name), no = convertToNewOverbarNotation(number);
  return { unit, body, pin: true, sexpr: `(pin ${type} ${shape} (at ${mm(x)} ${mm(-y)} ${orient}) (length ${mm(length)})${hidden ? " (hide yes)" : ""} (name ${q(nm)} (effects (font (size ${mm(nameSize)} ${mm(nameSize)})))) (number ${q(no)} (effects (font (size ${mm(numSize)} ${mm(numSize)})))))` };
}
function loadField(c: Cursor, sym: LSymbol): void {
  const m = /^F(\d+)/.exec(c.s.slice(c.pos)); if (!m) c.err("invalid field ID");
  const legacyId = parseInt(m[1], 10);
  const id = legacyId <= 3 ? legacyId : -1;
  let field: LField;
  if (id >= 0) field = sym.fields.find((f) => f.id === id)!;
  else { field = newField(-1, ""); sym.fields.push(field); }
  while (c.pos < c.s.length && c.s[c.pos] !== '"') c.pos++;
  if (c.pos >= c.s.length) c.err("unexpected end of line");
  const text = c.quoted(true);
  field.text = text === "~" ? "" : convertToNewOverbarNotation(text);
  field.x = IU(c.int()); field.y = -IU(c.int());
  field.size = IU(c.int());
  const o = c.char(); if (o === "H") field.vertical = false; else if (o === "V") field.vertical = true; else c.err("invalid field text orientation parameter");
  const vis = c.char(); if (vis === "V") field.visible = true; else if (vis === "I") field.visible = false; else c.err("invalid field text visibility parameter");
  if (c.more() && c.peek() !== '"') {
    const h = c.char(); if (!"CLR".includes(h)) c.err("invalid field text horizontal justification");
    field.h = h;
    const attrs = c.unquoted(true);
    if (!(attrs.length === 3 || attrs.length === 1)) c.err("invalid field text attributes size");
    if (!"CBT".includes(attrs[0])) c.err("invalid field text vertical justification");
    field.v = attrs[0];
    if (attrs.length === 3) {
      if (attrs[1] === "I") field.italic = true; else if (attrs[1] !== "N") c.err("invalid field text italic parameter");
      if (attrs[2] === "B") field.bold = true; else if (attrs[2] !== "N") c.err("invalid field text bold parameter");
    }
  }
  if (id >= 0) {
    field.name = MANDATORY[id];
    if (id === 1) field.text = sym.name;
  } else {
    const name = c.more() ? c.quoted(true) : "";
    if (!name) return;
    let cand = name, suffix = 0;
    while (sym.fields.some((f) => f !== field && f.name === cand)) cand = `${name}_${++suffix}`;
    field.name = cand;
  }
}

/** The symbols of a legacy .lib (and its .dcm, the old document file) by name: LIB_SYMBOL_MAP after Load. */
export function parseLegacyLibrary(text: string, dcm?: string | null): Map<string, LSymbol> {
  const lines = text.split(/\r?\n/);
  let i = 0;
  const out = new Map<string, LSymbol>();
  const head = new Cursor(lines[0] || "", 0, 1);
  if (!lines.length || !lines[0]) throw new LegacyLibError("Unexpected end of file.", 1);
  if (!head.word("EESchema-LIBRARY") && !head.word("EESchema-LIB")) head.err("file is not a valid symbol or symbol library file");
  if (!head.word("Version")) head.err("file is not a valid symbol or symbol library file");
  let major = head.int(), minor: number;
  if (head.peek() === "/") { major = 2; minor = 3; }
  else { if (head.peek() !== ".") head.err("invalid file version formatting in header"); head.pos++; minor = head.int(); }
  if (major < 1 || minor < 0 || minor > 99) head.err("invalid file version in header");
  const lt = head.word("SYMBOL") ? "symbol" : "eeschema";
  for (i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line[0] === "#" || /\s/.test(line[0])) continue;
    if (lt === "eeschema" && /^\$HEADER\b/.test(line)) {
      for (i++; i < lines.length && !/^\$ENDHEADER\b/.test(lines[i]); i++) { /* TimeStamp, ignored */ }
      if (i >= lines.length) throw new LegacyLibError("$ENDHEADER not found", i);
      continue;
    }
    if (/^DEF\b/.test(line)) i = loadPart(lines, i, major, minor, out);
  }
  if (LIB_VERSION(major, minor) <= LIB_VERSION(2, 4) && dcm) loadDocs(dcm, out);
  return out;
}

/** UnescapeString (common/string_utils.cpp) for the names the legacy files escaped. */
const unescape = unescapeLibId;

function loadPart(lines: string[], start: number, major: number, minor: number, map: Map<string, LSymbol>): number {
  let i = start;
  const rest = lines[i].replace(/^DEF\s*/, "");
  const t = rest.split(/[ \t\r\n]+/).filter((s) => s);
  const err = (m: string): never => { throw new LegacyLibError(m, i + 1); };
  if (t.length < 8) err("invalid symbol definition");
  let name = t[0]; if (name !== unescape(name)) name = unescape(name);
  const prefix = t[1];
  if (!/^[+-]?\d+$/.test(t[3])) err("invalid pin offset");
  if (!(t[4] === "Y" || t[4] === "N") || !(t[5] === "Y" || t[5] === "N")) err("expected Y or N");
  if (!/^[+-]?\d+$/.test(t[6])) err("invalid unit count");
  const sym: LSymbol = { name: "", pinNameOffset: IU(parseInt(t[3], 10)), showNumbers: t[4] !== "N", showNames: t[5] !== "N", unitCount: Math.max(1, parseInt(t[6], 10)),
    locked: false, power: false, fields: MANDATORY.map((n, k) => newField(k, n)), items: [], fpFilters: [], description: "", keywords: "" };
  const value = sym.fields[1], reference = sym.fields[0];
  if (!name) sym.name = "~";
  else if (name[0] !== "~") sym.name = name;
  else { sym.name = name.slice(1); value.visible = false; }
  if (prefix === "~") { reference.text = ""; reference.visible = false; } else reference.text = prefix;
  let k = 7;
  if (LIB_VERSION(major, minor) > 0 && LIB_VERSION(major, minor) <= LIB_VERSION(2, 2)) k++;
  else {
    const l = t[k++];
    if (l === "L") sym.locked = true; else if (l === "F" || l === "0") sym.locked = false; else err("expected L, F, or 0");
  }
  if (k < t.length) { if (t[k] === "P") sym.power = true; else if (t[k] !== "N") err("expected P or N"); }
  value.text = sym.name;
  let order = 0;
  for (i++; i < lines.length; i++) {
    const line = lines[i];
    const c = new Cursor(line, 0, i + 1);
    if (line[0] === "#") continue;
    if (c.word("Ti")) continue;
    if (c.word("ALIAS")) {
      for (const alias of c.s.slice(c.pos).split(/[ \t\r\n]+/).filter((s) => s)) {
        // loadAliases: a derived symbol with copies of the parent's mandatory fields, its value its own name
        const a: LSymbol = { ...sym, name: alias, fields: sym.fields.slice(0, 5).map((f) => ({ ...f })), items: [], fpFilters: [], description: "", keywords: "", parent: sym };
        a.fields[1].text = alias;
        map.set(alias, a);
      }
      continue;
    }
    if (line[0] === "F") { loadField(c, sym); continue; }
    if (c.word("DRAW")) {
      for (i++; i < lines.length; i++) {
        const d = new Cursor(lines[i], 0, i + 1);
        if (d.word("ENDDRAW")) break;
        const kind = lines[i][0] || "";
        const body = new Cursor(lines[i], 1, i + 1); body.ws();
        let item: Omit<LItem, "order"> | null = null;
        switch (kind) {
          case "A": item = loadArc(body); break;
          case "C": item = loadCircle(body); break;
          case "T": item = loadText(body, major, minor, sym); break;
          case "S": item = loadRect(body); break;
          case "X": item = loadPin(lines[i].slice(1), i + 1); break;
          case "P": item = loadPolyLine(body); break;
          case "B": item = loadBezier(body); break;
          case "#": case "\n": case "\r": case "": break;
          default: throw new LegacyLibError("undefined DRAW entry", i + 1);
        }
        if (item) sym.items.push({ ...item, order: order++ });
      }
      if (i >= lines.length) throw new LegacyLibError("File ended prematurely loading symbol draw element.", i);
      continue;
    }
    if (c.word("$FPLIST")) {
      for (i++; i < lines.length; i++) {
        const f = new Cursor(lines[i], 0, i + 1);
        if (f.word("$ENDFPLIST")) break;
        sym.fpFilters.push(f.unquoted());
      }
      if (i >= lines.length) throw new LegacyLibError("File ended prematurely while loading footprint filters.", i);
      continue;
    }
    if (c.word("ENDDEF")) { map.set(sym.name, sym); return i; }
  }
  throw new LegacyLibError("missing ENDDEF", i);
}

function loadDocs(text: string, map: Map<string, LSymbol>): void {
  const lines = text.split(/\r?\n/);
  if (!lines.length || !lines[0]) throw new LegacyLibError("symbol document library file is empty", 1);
  if (!lines[0].startsWith("EESchema-DOCLIB  Version 2.0")) throw new LegacyLibError("invalid document library file version formatting in header", 1);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line[0] === "#") continue;
    if (!line) continue;
    if (!/^\$CMP\b/.test(line)) throw new LegacyLibError("$CMP command expected", i + 1);
    const sym = map.get(line.slice(4).trim()) || null;
    for (i++; i < lines.length; i++) {
      const l = lines[i];
      if (/^\$ENDCMP\b/.test(l)) break;
      const t = l.slice(2).trim();
      switch (l[0] || "") {
        case "D": if (sym) sym.description = t; break;
        case "K": if (sym) sym.keywords = t; break;
        case "F": if (sym) sym.fields[3].text = t; break;
        case "": case "\n": case "\r": case "#": break;
        default: throw new LegacyLibError("expected token in symbol definition", i + 1);
      }
    }
  }
}

function fieldText(f: LField, name: string): string {
  return `(property ${q(name)} ${q(f.text)} (at ${mm(f.x)} ${mm(-f.y)} ${f.vertical ? 90 : 0}) (show_name no) (do_not_autoplace no)${f.visible ? "" : " (hide yes)"} ${effects(f.size, f.italic, f.bold, f.h, f.v)})`;
}

/**
 * A legacy symbol as SCH_IO_KICAD_SEXPR_LIB_CACHE::SaveSymbol writes it once flattened (LIB_SYMBOL::Flatten): an alias
 * takes its parent's body with its own mandatory fields.  `name` is the name it is written under.
 */
export function legacySymbolNode(sym: LSymbol, name = sym.name): N {
  const root = sym.parent || sym;
  const fields = sym.parent ? sym.fields.concat(root.fields.slice(5)) : sym.fields;
  let s = `(symbol ${q(name)}`;
  if (root.power) s += " (power global)";
  const demorgan = root.items.some((it) => it.body > 1);
  if (demorgan) s += " (body_styles demorgan)";
  if (!root.showNumbers) s += " (pin_numbers (hide yes))";
  const DEF_OFFSET = IU(20);
  if (root.pinNameOffset !== DEF_OFFSET || !root.showNames) s += " (pin_names" + (root.pinNameOffset !== DEF_OFFSET ? ` (offset ${mm(root.pinNameOffset)})` : "") + (root.showNames ? "" : " (hide yes)") + ")";
  s += " (exclude_from_sim no) (in_bom yes) (on_board yes) (in_pos_files yes) (duplicate_pin_numbers_are_jumpers no)";
  const descr = sym.parent ? sym.description || root.description : sym.description;
  for (const f of fields) {
    if (f.id === 4) { const d = { ...f, text: descr, visible: false }; s += " " + fieldText(d, "Description"); continue; }
    s += " " + fieldText(f, f.id >= 0 ? MANDATORY[f.id] : f.name || "Field42");
  }
  if (root.locked) s += ` (property "ki_locked" "" (at 0 0 0) (show_name no) (do_not_autoplace no) ${effects(IU(50), false, false, "C", "C")})`;
  const kw = sym.parent ? sym.keywords || root.keywords : sym.keywords;
  if (kw) s += ` (property "ki_keywords" ${q(kw)} (at 0 0 0) (show_name no) (do_not_autoplace no) (hide yes) ${effects(IU(50), false, false, "C", "C")})`;
  if (root.fpFilters.length) s += ` (property "ki_fp_filters" ${q(root.fpFilters.join(" "))} (at 0 0 0) (show_name no) (do_not_autoplace no) (hide yes) ${effects(IU(50), false, false, "C", "C")})`;
  // GetUnitDrawItems: the drawing grouped by unit and body style
  const groups = new Map<string, LItem[]>();
  for (const it of root.items) { const key = `${it.unit}_${it.body}`; const g = groups.get(key) || []; g.push(it); groups.set(key, g); }
  const keys = Array.from(groups.keys()).sort((a, b) => { const [ua, ba] = a.split("_").map(Number), [ub, bb] = b.split("_").map(Number); return ua - ub || ba - bb; });
  const sub = name.indexOf(":") >= 0 ? name.slice(name.indexOf(":") + 1) : name;
  for (const k of keys) s += ` (symbol ${q(`${sub}_${k}`)} ${groups.get(k)!.map((it) => it.sexpr).join(" ")})`;
  s += " (embedded_fonts no))";
  const n = K().parse(s);
  if (!n) throw new Error("bad symbol " + name);
  return n;
}

// ---------------------------------------------------------------- PinsConflictWith
interface PinInfo { unit: number; body: number; x: number; y: number; number: string; name: string; type: string; orient: number; length: number }
/** LIB_SYMBOL::GetGraphicalPins of a (flattened) s-expression symbol: every pin with its unit and body style. */
export function graphicalPins(sym: N): PinInfo[] {
  const out: PinInfo[] = [];
  for (const u of K().kids(sym, "symbol")) {
    const m = /_(\d+)_(\d+)$/.exec(str(u[1])); const unit = m ? +m[1] : 0, body = m ? +m[2] : 0;
    for (const p of K().kids(u, "pin")) {
      const at = K().kid(p, "at") || [], len = K().kid(p, "length") || [];
      out.push({ unit, body, x: Math.round(Number(at[1]) * 10000), y: Math.round(Number(at[2]) * 10000), orient: Math.round(Number(at[3]) || 0),
        number: str((K().kid(p, "number") || [])[1]), name: str((K().kid(p, "name") || [])[1]), type: str(p[1]), length: Math.round(Number(len[1]) * 10000) });
    }
  }
  return out;
}
/** LIB_SYMBOL::PinsConflictWith: true when one of this symbol's pins has no identical pin (by the tests asked for) at its place in the other. */
export function pinsConflictWith(a: N, b: N, nums: boolean, names: boolean, type: boolean, orient: boolean, length: boolean): boolean {
  const other = graphicalPins(b);
  for (const p of graphicalPins(a)) {
    const found = other.some((o) => o.unit === p.unit && o.body === p.body && o.x === p.x && o.y === p.y
      && (!nums || o.number === p.number) && (!names || o.name === p.name) && (!type || o.type === p.type)
      && (!orient || o.orient === p.orient) && (!length || o.length === p.length));
    if (!found) return true;
  }
  return false;
}

// ---------------------------------------------------------------- the rescuer
/** One schematic symbol as getSymbols lists it. */
export interface RescueSymbol { docId: string; id: string; libId: string; unit: number; bodyStyle: number; node: N }
/** RESCUE_SYMBOL_LIB_TABLE_CANDIDATE */
export interface RescueCandidate { requestedId: string; newId: string; cache: N | null; lib: N | null; unit: number; bodyStyle: number }

/** LIB_ID::HasIllegalChars: the item name holds one of GetLibIdForbiddenChars. */
export const hasIllegalChars = (item: string): boolean => /[<>"\\:\t\n\r]/.test(item);

/** getSymbols: every symbol of every screen, each screen's in its Items().OfType( SCH_SYMBOL_T ) order (screenSymbolOrder;
 *  `displayed` as for loadedScreenTree), then sorted by LIB_ID (std::sort over LIB_ID operator<). */
export function rescueSymbols(screens: { docId: string; doc: KDoc; displayed?: number }[], ctx: OpenContext = {}): RescueSymbol[] {
  const out: RescueSymbol[] = [];
  for (const s of screens) for (const it of screenSymbolOrder(s.doc, s.displayed ?? 1, ctx)) {
    const n = it.node as N;
    const unit = Number((K().kid(n, "unit") || [])[1]) || 1;
    const bs = K().kid(n, "body_style") || K().kid(n, "convert");
    out.push({ docId: s.docId, id: it.id, libId: str((K().kid(n, "lib_id") || [])[1]), unit, bodyStyle: bs ? Number(bs[1]) || 1 : 1, node: n });
  }
  stdSort(out, (a, b) => compareLibIds(a.libId, b.libId) < 0);   // std::sort( …, sort_by_libid ): libstdc++'s order among equal ids
  return out;
}

/**
 * RESCUE_SYMBOL_LIB_TABLE_CANDIDATE::FindRescues.  `cacheFind` is findSymbol( name, LegacySchLibs, true ) (null when
 * the project has no cache library); `libFind` the library table's symbol and its root (SchGetLibSymbol, GetRootSymbol)
 * or null; `rescueNick` the rescue library's name (GetRescueLibraryFileName: "<schematic>-rescue").
 */
export function findRescues(symbols: RescueSymbol[], cacheFind: (name: string) => N | null, libFind: (libId: string) => { symbol: N | null; root: N | null } | null, rescueNick: string): RescueCandidate[] {
  const map = new Map<string, RescueCandidate>();
  let old: string | null = null;
  for (const s of symbols) {
    if (old === s.libId) continue;
    old = s.libId;
    const { nick, item } = splitLibId(s.libId);
    let cache = cacheFind(s.libId);
    if (!cache) cache = cacheFind(`${nick}-${item}`);
    const found = libFind(s.libId);
    let lib = found && found.symbol ? found.symbol : null;
    if (!cache && !lib) continue;
    // a derived symbol: its root symbol's pins are tested
    if (lib && K().kid(lib, "extends")) lib = found && found.root ? found.root : null;
    else if (lib && found && found.root) lib = found.root;
    if (!hasIllegalChars(item)) {
      if (cache && lib && !pinsConflictWith(cache, lib, true, true, true, true, false)) continue;
      if (!cache && lib) continue;
    }
    const newId = `${rescueNick}:${escapeLibId(item)}-${nick}`;
    map.set(s.libId, { requestedId: s.libId, newId, cache, lib, unit: s.unit, bodyStyle: s.bodyStyle });
  }
  return Array.from(map.values()).sort((a, b) => compareLibIds(a.requestedId, b.requestedId));
}

/** RESCUE_SYMBOL_LIB_TABLE_CANDIDATE::GetActionDescription */
export function actionDescription(c: RescueCandidate): string {
  if (!c.cache && !c.lib) return `Cannot rescue symbol ${unescapeLibId(splitLibId(c.requestedId).item)} which is not available in any library or the cache.`;
  if (c.cache && !c.lib) return `Rescue symbol ${unescapeLibId(c.requestedId)} found only in cache library to ${unescapeLibId(c.newId)}.`;
  return `Rescue modified symbol ${unescapeLibId(c.requestedId)} to ${unescapeLibId(c.newId)}`;
}

/** RESCUER::RemoveDuplicates: the first candidate of each requested name. */
export function removeDuplicates(cands: RescueCandidate[]): RescueCandidate[] {
  const seen = new Set<string>();
  return cands.filter((c) => (seen.has(c.requestedId) ? false : (seen.add(c.requestedId), true)));
}

/** The symbol PerformAction adds to the rescue library: ( cache ?: lib )->Flatten() named after the new id; null when neither exists (the rescue then fails). */
export function rescuedSymbol(c: RescueCandidate): N | null {
  const src = c.cache || c.lib; if (!src) return null;
  const n = K().cloneNode(src) as N;
  const was = str(n[1]), wasItem = was.indexOf(":") >= 0 ? was.slice(was.indexOf(":") + 1) : was;
  const item = splitLibId(c.newId).item;
  n[1] = item;
  for (const sub of K().kids(n, "symbol")) { const s = str(sub[1]); if (s.startsWith(wasItem + "_")) sub[1] = item + s.slice(wasItem.length); }
  return n;
}

/**
 * The rescue library as SYMBOL_LIB_TABLE_RESCUER::WriteRescueLibrary saves it: the symbols an earlier rescue left in
 * it (OpenRescueLibrary) and the new ones, one per name (SaveSymbol replaces a symbol of the same name).
 */
export function rescueLibraryText(existing: string | null, added: N[]): string {
  let lib;
  try { lib = parseLibrary(existing || NEW_LIBRARY_TEXT); } catch { lib = parseLibrary(NEW_LIBRARY_TEXT); }
  for (const n of added) lib.symbols.set(str(n[1]), n);
  return serializeLibrary(lib);
}

/** The instances list of the dialog (PopulateInstanceList): reference (GetRef on the current sheet) and value of every symbol of the requested id. */
export function instanceRows(symbols: RescueSymbol[], requestedId: string, instPath: string): string[][] {
  const out: string[][] = [];
  for (const s of symbols) {
    if (s.libId !== requestedId) continue;
    const value = K().kids(s.node, "property").find((p) => str(p[1]) === "Value");
    out.push([symbolInstanceRef(s.node, instPath).ref, value ? str(value[2]) : ""]);
  }
  return out;
}

// ---------------------------------------------------------------- the legacy symbol library writer
// SCH_IO_KICAD_LEGACY_LIB_CACHE::Save / SaveSymbol / saveArc / saveBezier / saveCircle / saveField / savePin /
// savePolyLine / saveRectangle / saveText (sch_io_kicad_legacy_lib_cache.cpp), written from the flattened s-expression
// symbols the editor holds (LIB_SYMBOL).  The rescue writes the library without its .dcm (PropNoDocFile).
/** schIUScale.IUToMils: KiROUND( iu / 254 ). */
const toMils = (iu: number): number => kiRound(iu / 254);
/** An s-expression millimetre value in internal units (100 nm). */
const iuOf = (v: unknown): number => kiRound(Number(v || 0) * 10000);
/** EscapedUTF8: wrapped in quotes, '"' and '\' escaped (ReadDelimitedText's convention). */
const escapedUTF8 = (s: string): string => '"' + s.replace(/[\\"]/g, (c) => "\\" + c) + '"';
/** StrNumCmp( a, b, CMP_T::CASE_SENSITIVE ). */
export function strNumCmpCase(a: string, b: string): number {
  let i = 0, j = 0;
  const dig = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";
  while (i < a.length && j < b.length) {
    let c1 = a[i], c2 = b[j];
    if (dig(c1) && dig(c2)) {
      let n1 = 0, n2 = 0;
      do { n1 = n1 * 10 + (a.charCodeAt(i) - 48); i++; } while (i < a.length && dig(a[i]));
      do { n2 = n2 * 10 + (b.charCodeAt(j) - 48); j++; } while (j < b.length && dig(b[j]));
      if (n1 < n2) return -1;
      if (n1 > n2) return 1;
      c1 = i < a.length ? a[i] : "\0"; c2 = j < b.length ? b[j] : "\0";
    }
    if (c1 < c2) return -1;
    if (c1 > c2) return 1;
    if (i < a.length) i++;
    if (j < b.length) j++;
  }
  if (i >= a.length && j < b.length) return -1;
  if (i < a.length && j >= b.length) return 1;
  return 0;
}
const hasToken = (n: N, tok: string): boolean => n.some((x) => x === tok);
/** A yes/no flag: (key yes) / (key) / a bare token. */
const flagOn = (n: N, key: string): boolean => { const k = K().kid(n, key); return k ? (k.length < 2 || str(k[1]) !== "no") : hasToken(n, key); };
interface TextFx { size: number; italic: boolean; bold: boolean; h: string; v: string; hidden: boolean }
function textFx(n: N): TextFx {
  const fx = K().kid(n, "effects"), font = fx ? K().kid(fx, "font") : null, sz = font ? K().kid(font, "size") : null, j = fx ? K().kid(fx, "justify") : null;
  const js = j ? j.slice(1).map(str) : [];
  return { size: sz ? iuOf(sz[2] !== undefined ? sz[2] : sz[1]) : 500, italic: !!font && flagOn(font, "italic"), bold: !!font && flagOn(font, "bold"),
    h: js.includes("left") ? "L" : js.includes("right") ? "R" : "C", v: js.includes("bottom") ? "B" : js.includes("top") ? "T" : "C",
    hidden: flagOn(n, "hide") || (!!fx && flagOn(fx, "hide")) };
}
const FILL_TAB: Record<string, string> = { none: "N", outline: "F", background: "f" };
/** fill_tab[ GetFillMode() - 1 ]: NO_FILL N, FILLED_SHAPE F, FILLED_WITH_BG_BODYCOLOR f (the other modes have no legacy letter). */
const fillChar = (n: N): string => { const f = K().kid(n, "fill"), t = f ? K().kid(f, "type") : null; return FILL_TAB[t ? str(t[1]) : "none"] || "N"; };
const widthIU = (n: N): number => { const s = K().kid(n, "stroke"), w = s ? K().kid(s, "width") : null; return w ? iuOf(w[1]) : 0; };
/** parseXY( true ): an s-expression point in internal units, Y down. */
const xyIU = (p: N | null): [number, number] => (p ? [iuOf(p[1]), -iuOf(p[2])] : [0, 0]);
/** CalcArcCenter( start, mid, end ) rounded to internal units. */
function arcCenterOf(s: [number, number], m: [number, number], e: [number, number]): [number, number] {
  const ax = s[0], ay = s[1], bx = m[0], by = m[1], cx = e[0], cy = e[1];
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (!d) return [kiRound((ax + cx) / 2), kiRound((ay + cy) / 2)];
  const a2 = ax * ax + ay * ay, b2 = bx * bx + by * by, c2 = cx * cx + cy * cy;
  return [kiRound((a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d), kiRound((a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d)];
}
/** EDA_ANGLE( VECTOR2D ) in degrees. */
function vecAngle(x: number, y: number): number {
  if (x === 0 && y === 0) return 0;
  if (y === 0) return x >= 0 ? 0 : -180;
  if (x === 0) return y >= 0 ? 90 : -90;
  if (x === y) return x >= 0 ? 45 : -135;
  if (x === -y) return x >= 0 ? -45 : 135;
  return (Math.atan2(y, x) * 180) / Math.PI;
}
const normalize180 = (a: number): number => { let v = a % 720; while (v <= -180) v += 360; while (v > 180) v -= 360; return v; };
const tenths = (deg: number): number => kiRound(deg * 10);
interface DrawItem { kind: "shape" | "text" | "pin"; shape: number; unit: number; body: number; pos: [number, number]; start: [number, number]; end: [number, number]; extra: number[]; line: string; text?: string; pin?: { number: string; name: string; length: number; orient: number; shape: number; type: number; hidden: boolean; numSize: number; nameSize: number } }
const SHAPE_ORDER: Record<string, number> = { rectangle: 1, arc: 2, circle: 3, polyline: 4, bezier: 5 };
const PIN_ORIENT: Record<number, [string, number]> = { 0: ["R", 0], 90: ["U", 2], 180: ["L", 1], 270: ["D", 3] };   // PIN_ORIENTATION: RIGHT, LEFT, UP, DOWN
const PIN_SHAPE: [string, string][] = [["line", ""], ["inverted", "I"], ["clock", "C"], ["inverted_clock", "IC"], ["input_low", "L"], ["clock_low", "CL"], ["output_low", "V"], ["edge_clock_high", "F"], ["non_logic", "X"]];
const PIN_ETYPE: [string, string][] = [["input", "I"], ["output", "O"], ["bidirectional", "B"], ["tri_state", "T"], ["passive", "P"], ["free", "I"], ["unspecified", "U"], ["power_in", "W"], ["power_out", "w"], ["open_collector", "C"], ["open_emitter", "E"], ["no_connect", "N"]];
/** The draw items of one unit / body style sub-symbol, each with its legacy line. */
function drawItems(sub: N, unit: number, body: number): DrawItem[] {
  const out: DrawItem[] = [];
  for (const it of sub.slice(2)) {
    if (!Array.isArray(it)) continue;
    const kind = str(it[0]), w = toMils(widthIU(it)), fill = fillChar(it);
    const base = { unit, body, shape: SHAPE_ORDER[kind] ?? -1, extra: [] as number[] };
    if (kind === "rectangle") {
      const s = xyIU(K().kid(it, "start")), e = xyIU(K().kid(it, "end"));
      out.push({ ...base, kind: "shape", pos: s, start: s, end: e, line: `S ${toMils(s[0])} ${toMils(-s[1])} ${toMils(e[0])} ${toMils(-e[1])} ${unit} ${body} ${w} ${fill}` });
    } else if (kind === "circle") {
      const c = xyIU(K().kid(it, "center")), r = iuOf((K().kid(it, "radius") || [])[1]);
      out.push({ ...base, kind: "shape", pos: c, start: c, end: [c[0] + r, c[1]], line: `C ${toMils(c[0])} ${toMils(-c[1])} ${toMils(r)} ${unit} ${body} ${w} ${fill}` });
    } else if (kind === "arc") {
      const s = xyIU(K().kid(it, "start")), e = xyIU(K().kid(it, "end")), mid = K().kid(it, "mid");
      let c: [number, number];
      if (mid) c = arcCenterOf(s, xyIU(mid), e);
      else { const rad = K().kid(it, "radius"); c = xyIU(rad ? K().kid(rad, "at") : null); }
      const r = kiRound(Math.hypot(s[0] - c[0], s[1] - c[1]));
      // CalcArcAngles( endAngle, startAngle ): the angles are taken the other way round, then Normalize180
      let a1 = vecAngle(s[0] - c[0], s[1] - c[1]), a2 = vecAngle(e[0] - c[0], e[1] - c[1]);
      if (a2 === a1) a2 = a1 + 360;
      while (a2 < a1) a2 += 360;
      const endAngle = normalize180(a1), startAngle = normalize180(a2);
      const m = mid ? xyIU(mid) : c;
      out.push({ ...base, kind: "shape", pos: c, start: s, end: e, extra: [m[0], m[1]], line: `A ${toMils(c[0])} ${toMils(-c[1])} ${toMils(r)} ${tenths(startAngle)} ${tenths(endAngle)} ${unit} ${body} ${w} ${fill} ${toMils(s[0])} ${toMils(-s[1])} ${toMils(e[0])} ${toMils(-e[1])}` });
    } else if (kind === "polyline" || kind === "bezier") {
      const pts = K().kids(K().kid(it, "pts") || ["pts"], "xy").map((p) => xyIU(p));
      if (!pts.length) continue;
      if (kind === "polyline") {
        out.push({ ...base, kind: "shape", pos: pts[0], start: pts[0], end: pts[pts.length - 1], line: `P ${pts.length} ${unit} ${body} ${w}${pts.map((p) => ` ${toMils(p[0])} ${-toMils(p[1])}`).join("")} ${fill}` });
      } else {
        const q = [0, 1, 2, 3].map((k) => pts[k] || pts[pts.length - 1]);
        out.push({ ...base, kind: "shape", pos: q[0], start: q[0], end: q[3], extra: [q[1][0], q[1][1], q[2][0], q[2][1]], line: `B 4 ${unit} ${body} ${w} ${q.map((p) => `${toMils(p[0])} ${toMils(-p[1])}`).join(" ")} ${fill}` });
      }
    } else if (kind === "text") {
      const own = it[1] === "private" ? 2 : 1;
      let text = str(it[own]);
      const at = K().kid(it, "at") || [], p = xyIU(at), angle = kiRound(Number(at[3] || 0)), fx = textFx(it);
      if (/[ ~"]/.test(text)) text = '"' + text.replace(/"/g, "''") + '"';
      out.push({ ...base, kind: "text", pos: p, start: p, end: p, text: str(it[own]),
        line: `T ${angle} ${toMils(p[0])} ${toMils(-p[1])} ${toMils(fx.size)} ${fx.hidden ? 1 : 0} ${unit} ${body} ${text} ${fx.italic ? "Italic" : "Normal"} ${fx.bold ? 1 : 0} ${fx.h} ${fx.v}` });
    } else if (kind === "pin") {
      const at = K().kid(it, "at") || [], p = xyIU(at), deg = ((kiRound(Number(at[3] || 0)) % 360) + 360) % 360, len = iuOf((K().kid(it, "length") || [])[1]);
      const nm = K().kid(it, "name"), nb = K().kid(it, "number"), name = nm ? str(nm[1]) : "", number = nb ? str(nb[1]) : "";
      const hidden = flagOn(it, "hide"), etype = Math.max(0, PIN_ETYPE.findIndex((x) => x[0] === str(it[1]))), shp = Math.max(0, PIN_SHAPE.findIndex((x) => x[0] === str(it[2])));
      const [oc, oi] = PIN_ORIENT[deg] || ["L", 1];
      const numSize = nb ? textFx(nb).size : 500, nameSize = nm ? textFx(nm).size : 500;
      let line = `X ${name ? name : "~"} ${number ? number : "~"} ${toMils(p[0])} ${toMils(-p[1])} ${toMils(len)} ${oc} ${toMils(numSize)} ${toMils(nameSize)} ${unit} ${body} ${PIN_ETYPE[etype][1]}`;
      if (shp !== 0 || hidden) line += " ";
      if (hidden) line += "N";
      line += PIN_SHAPE[shp][1];
      out.push({ ...base, kind: "pin", pos: p, start: p, end: p, line, pin: { number, name, length: len, orient: oi, shape: shp, type: etype, hidden, numSize, nameSize } });
    }
  }
  return out;
}
/** LIB_ITEMS_CONTAINER::sort: shapes (SCH_SHAPE::compare), then texts (SCH_TEXT::operator<), then pins (SCH_PIN::compare). */
function sortDrawItems(items: DrawItem[]): DrawItem[] {
  const cmpShape = (a: DrawItem, b: DrawItem): number => {
    if (a.pos[0] !== b.pos[0]) return a.pos[0] - b.pos[0];
    if (a.pos[1] !== b.pos[1]) return a.pos[1] - b.pos[1];
    const e = (x: number, y: number): number => (Math.abs(x - y) > 2 ? x - y : 0);
    return e(a.start[0], b.start[0]) || e(a.start[1], b.start[1]) || e(a.end[0], b.end[0]) || e(a.end[1], b.end[1]) || (a.shape - b.shape)
      || a.extra.reduce((r, v, k) => r || e(v, b.extra[k] ?? v), 0);
  };
  const cmpText = (a: DrawItem, b: DrawItem): number => (a.pos[0] !== b.pos[0] ? a.pos[0] - b.pos[0] : a.pos[1] !== b.pos[1] ? a.pos[1] - b.pos[1] : (a.text! < b.text! ? -1 : a.text! > b.text! ? 1 : 0));
  const cmpPin = (a: DrawItem, b: DrawItem): number => {
    const p = a.pin!, q = b.pin!;
    if (p.number !== q.number) return strNumCmpCase(p.number, q.number);
    if (a.pos[0] !== b.pos[0]) return a.pos[0] - b.pos[0];
    if (a.pos[1] !== b.pos[1]) return a.pos[1] - b.pos[1];
    return (p.length - q.length) || (p.orient - q.orient) || (p.shape - q.shape) || (p.type - q.type) || (Number(p.hidden) - Number(q.hidden)) || (p.numSize - q.numSize) || (p.nameSize - q.nameSize);
  };
  const by = (k: DrawItem["kind"], f: (a: DrawItem, b: DrawItem) => number): DrawItem[] => items.filter((x) => x.kind === k).sort(f);
  return [...by("shape", cmpShape), ...by("text", cmpText), ...by("pin", cmpPin)];
}
const MANDATORY_ORDER = ["Reference", "Value", "Footprint", "Datasheet", "Description"];
/** SaveSymbol: one root symbol (already flattened) with its alias names. */
export function legacySymbolText(sym: N, aliasNames: string[] = []): string {
  const props = K().kids(sym, "property").filter((p) => p[1] !== "private" || typeof p[3] !== "string");
  const propName = (p: N): string => str(p[1] === "private" ? p[2] : p[1]), propText = (p: N): string => str(p[1] === "private" ? p[3] : p[2]);
  const prop = (name: string): N | undefined => props.find((p) => propName(p) === name);
  const value = prop("Value"), reference = prop("Reference");
  const valueText = value ? propText(value) : "", refText = reference ? propText(reference) : "";
  const subs = K().kids(sym, "symbol");
  let unitCount = 1;
  for (const u of subs) { const m = /_(\d+)_(\d+)$/.exec(str(u[1])); if (m) unitCount = Math.max(unitCount, +m[1]); }
  const pn = K().kid(sym, "pin_names"), off = pn ? K().kid(pn, "offset") : null;
  const pinNameOffset = off ? iuOf(off[1]) : 200 * 254 / 10;   // DEFAULT_PIN_NAME_OFFSET, 20 mils
  const showNames = !(pn && flagOn(pn, "hide")), pnum = K().kid(sym, "pin_numbers"), showNumbers = !(pnum && flagOn(pnum, "hide"));
  const pw = K().kid(sym, "power"), globalPower = !!pw && str(pw[1]) !== "local";
  const locked = !!prop("ki_locked");
  let s = `#\n# ${valueText}\n#\n`;
  s += `DEF ${valueText} ${refText ? refText : "~"} 0 ${toMils(pinNameOffset)} ${showNumbers ? "Y" : "N"} ${showNames ? "Y" : "N"} ${unitCount} ${locked ? "L" : "F"} ${globalPower ? "P" : "N"}\n`;
  // GetFields sorted by ordinal: the mandatory fields by id (each one exists), then the user fields in their order
  const fields: { name: string; node: N | null; mandatory: boolean; defVisible: boolean }[] = MANDATORY_ORDER.map((n, i) => ({ name: n, node: prop(n) || null, mandatory: true, defVisible: i < 2 }));
  for (const p of props) { const n = propName(p); if (!MANDATORY_ORDER.includes(n) && !n.startsWith("ki_")) fields.push({ name: n, node: p, mandatory: false, defVisible: true }); }
  fields.forEach((f, idx) => {
    const p = f.node, text = p ? propText(p) : "", at = p ? K().kid(p, "at") || [] : [], pos = xyIU(at.length ? at : null), fx = p ? textFx(p) : { size: 500, italic: false, bold: false, h: "C", v: "C", hidden: !f.defVisible };
    const ang = ((kiRound(Number(at[3] || 0)) % 360) + 360) % 360;
    let line = `F${idx} ${escapedUTF8(text)} ${toMils(pos[0])} ${toMils(-pos[1])} ${toMils(fx.size)} ${ang === 0 || ang === 180 ? "H" : "V"} ${fx.hidden ? "I" : "V"} ${fx.h} ${fx.v}${fx.italic ? "I" : "N"}${fx.bold ? "B" : "N"}`;
    if (!f.mandatory && f.name && f.name !== `Field${idx}`) line += " " + escapedUTF8(f.name);
    s += line + "\n";
  });
  if (aliasNames.length) s += "ALIAS" + aliasNames.map((a) => " " + a).join("") + "\n";
  const filt = prop("ki_fp_filters"), filters = filt ? propText(filt).split(/\s+/).filter(Boolean) : [];
  if (filters.length) s += "$FPLIST\n" + filters.map((f) => ` ${f}\n`).join("") + "$ENDFPLIST\n";
  const items: DrawItem[] = [];
  for (const u of subs) { const m = /_(\d+)_(\d+)$/.exec(str(u[1])); items.push(...drawItems(u, m ? +m[1] : 0, m ? +m[2] : 0)); }
  if (items.length) s += "DRAW\n" + sortDrawItems(items).map((d) => d.line + "\n").join("") + "ENDDRAW\n";
  return s + "ENDDEF\n";
}
/** SCH_IO_KICAD_LEGACY_LIB_CACHE::Save: the header, every root symbol by name (LIB_SYMBOL_MAP order), the footer. */
export function legacyLibraryText(symbols: N[]): string {
  const byName = new Map<string, N>(); for (const n of symbols) byName.set(str(n[1]), n);
  const names = Array.from(byName.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let s = "EESchema-LIBRARY Version 2.4\n#encoding utf-8\n";
  for (const n of names) { const sym = byName.get(n)!; if (K().kid(sym, "extends")) continue; s += legacySymbolText(sym, names.filter((a) => { const d = byName.get(a)!, ex = K().kid(d, "extends"); return !!ex && str(ex[1]) === n; })); }
  return s + "#\n#End Library\n";
}

// ---------------------------------------------------------------- LEGACY_RESCUER
/** One library of LEGACY_SYMBOL_LIBS: its name (the file's stem), whether it is the project cache, its symbols. */
export interface LegacyLib { name: string; cache: boolean; symbols: Map<string, LSymbol> }
/** RESCUE_CASE_CANDIDATE / RESCUE_CACHE_CANDIDATE (`kind`), in the shape the dialog shows. */
export interface LegacyCandidate extends RescueCandidate { kind: "case" | "cache" }
/** findSymbol( name, libs, aCached ): the first library of that kind holding the name. */
function findLegacySymbol(libs: LegacyLib[], name: string, cached: boolean): LSymbol | null {
  for (const l of libs) { if (l.cache !== cached) continue; const s = l.symbols.get(name); if (s) return s; }
  return null;
}
/** LEGACY_RESCUER::FindCandidates: RESCUE_CASE_CANDIDATE::FindRescues, then RESCUE_CACHE_CANDIDATE::FindRescues,
 *  each grouped by the symbols' item names and kept in a map by name. */
export function findLegacyRescues(symbols: RescueSymbol[], libs: LegacyLib[]): LegacyCandidate[] {
  const node = (s: LSymbol | null, name?: string): N | null => (s ? legacySymbolNode(s, name) : null);
  const caseMap = new Map<string, LegacyCandidate>(), cacheMap = new Map<string, LegacyCandidate>();
  let last: string | null = null;
  for (const s of symbols) {
    const name = splitLibId(s.libId).item;
    if (last === name) continue;
    last = name;
    // LEGACY_SYMBOL_LIBS::FindLibSymbol over every library, the cache too
    if (libs.some((l) => l.symbols.has(name))) continue;
    // FindLibraryNearEntries: each library's names (sorted) equal without case
    const near: LSymbol[] = [];
    for (const l of libs) { for (const n of Array.from(l.symbols.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) if (n.toLowerCase() === name.toLowerCase()) near.push(l.symbols.get(n)!); }
    if (!near.length) continue;
    caseMap.set(name, { kind: "case", requestedId: name, newId: near[0].name, cache: null, lib: node(near[0]), unit: s.unit, bodyStyle: s.bodyStyle });
  }
  last = null;
  for (const s of symbols) {
    const name = splitLibId(s.libId).item;
    if (last === name) continue;
    last = name;
    let cache = findLegacySymbol(libs, name, true);
    const lib = findLegacySymbol(libs, name, false);
    const { nick, item } = splitLibId(s.libId);
    if (!cache && nick && item) cache = findLegacySymbol(libs, `${nick}-${item}`, true);
    const cacheN = node(cache), libN = node(lib);
    if (cacheN && libN && !pinsConflictWith(cacheN, libN, true, true, true, true, false)) continue;
    if (!cacheN && libN) continue;
    cacheMap.set(name, { kind: "cache", requestedId: name, newId: name, cache: cacheN, lib: libN, unit: s.unit, bodyStyle: s.bodyStyle });
  }
  const byName = (m: Map<string, LegacyCandidate>): LegacyCandidate[] => Array.from(m.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((k) => m.get(k)!);
  return [...byName(caseMap), ...byName(cacheMap)];
}
/** RESCUE_CASE_CANDIDATE / RESCUE_CACHE_CANDIDATE::GetActionDescription */
export function legacyActionDescription(c: LegacyCandidate): string {
  if (c.kind === "case") return `Rename ${c.requestedId} to ${c.newId}`;
  if (!c.cache && !c.lib) return `Cannot rescue symbol ${c.requestedId} which is not available in any library or the cache.`;
  if (c.cache && !c.lib) return `Rescue symbol ${c.requestedId} found only in cache library to ${c.newId}.`;
  return `Rescue modified symbol ${c.requestedId} to ${c.newId}`;
}
/** PerformAction's symbol: ( cache ?: lib )->Flatten() renamed to the new name; null for one found nowhere (a valid case: nothing is added). */
export function legacyRescuedSymbol(c: LegacyCandidate): N | null {
  const src = c.cache || c.lib; if (!src) return null;
  const n = K().cloneNode(src) as N;
  const was = str(n[1]); n[1] = c.newId;
  for (const sub of K().kids(n, "symbol")) { const s = str(sub[1]); if (s.startsWith(was + "_")) sub[1] = c.newId + s.slice(was.length); }
  return n;
}
/** WriteRescueLibrary's library list: the rescue library first, once (LEGACY_SYMBOL_LIBS::SetLibNamesAndPaths). */
export function legacyLibNamesWithRescue(names: string[], rescue: string): string[] { return [rescue, ...names.filter((n) => n !== rescue)]; }
/** LoadAllLibraries' file for a listed name: "<name>.lib" relative to the project, else in the search stack's
 *  directories (the project's, then each legacy_lib_dir entry); null when none holds it. */
export function legacyLibPath(name: string, projectDir: string, libDirs: string[], exists: (path: string) => boolean): string | null {
  const join = (d: string, f: string): string => (d ? d.replace(/\/+$/, "") + "/" + f : f).replace(/^\.\//, "");
  const file = name + ".lib";
  if (exists(join(projectDir, file))) return join(projectDir, file);
  for (const d of [projectDir, ...libDirs.map((x) => (/^(\/|[A-Za-z]:)/.test(x) ? x : join(projectDir, x)))]) { const p = join(d, file.split("/").pop()!); if (exists(p)) return p; }
  return null;
}

/** A library symbol stored under `key` (SaveSymbol( sym, out, aLibName ): the name and its units' "<item>_<u>_<b>" names). */
export function libSymbolAs(def: N, key: string): N {
  const n = K().cloneNode(def) as N, was = str(n[1]), wasItem = splitLibId(was).item, item = splitLibId(key).item;
  n[1] = key;
  for (const sub of K().kids(n, "symbol")) { const s = str(sub[1]); if (s.startsWith(wasItem + "_")) sub[1] = item + s.slice(wasItem.length); }
  return n;
}
/** wxString::compare: by code point (std::map< wxString, … > order). */
export function wxStringCmp(a: string, b: string): number {
  const x = Array.from(a), y = Array.from(b), n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) { const p = x[i].codePointAt(0)!, q = y[i].codePointAt(0)!; if (p !== q) return p < q ? -1 : 1; }
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}
/** wxString::ToLong( &v ) (base 10): wxStrtol reads it all (leading isspace, a sign, digits), something was read, no ERANGE. */
export function wxToLong(t: string): boolean {
  const m = /^[ \t\n\v\f\r]*([+-]?)(\d+)$/.exec(t); if (!m) return false;
  const v = BigInt(m[1] + m[2]); return v <= 9223372036854775807n && v >= -9223372036854775808n;   // LONG_MAX / LONG_MIN (LP64)
}
/** One schematic symbol as UpdateSymbolLinks and Append see it: its id, lib_id and (lib_name …) (m_schLibSymbolName). */
/** A symbol's m_part as LIB_SYMBOL::Compare sees it: its own name (m_name / m_libId, the name it was read or renamed
 *  under) and its content. */
export interface RelinkPart { ident: string; part: N }
/** `part` (when given) is the symbol's m_part; otherwise the screen library's entry it is filed under. */
export interface RelinkSymbol { id: string; libId: string; libName: string | null; part?: RelinkPart | null }
export interface RelinkResult { id: string; libId: string; libName: string | null; key: string | null; def: N | null; changed: boolean; part: RelinkPart | null }
/**
 * A valid lib id's library symbol as SCH_SCREEN::UpdateSymbolLinks gets it: libs->LoadSymbol( lib id ) (the library
 * row's symbol, flattened), else, with a legacy library list whose last entry is the cache (legacyLibs->back()), the
 * cache's FindSymbol( lib id with every ':' made '_' ); null when neither has it (the symbol keeps its own m_part).
 */
export type SymbolLinker = (libId: string) => RelinkPart | null;

/**
 * The symbol library table rescue's SymbolLinker: a lib id of the rescue library (`rescueNick`) is loaded from the
 * library just written (`rescueText`, LoadSymbol of the saved file: the symbol flattened over its parents), any other
 * from the library tables (`libSymbol`: the lookup's flattened symbol, null when its library or the symbol is not
 * there); failing that, the project's legacy cache library when it is the last legacy library (`cacheFind`, null when
 * there is none: GetLibraryCount() is 0, or the last library is no cache and wxCHECK2 skips the symbol), searched for
 * the lib id with every ':' replaced by '_' (wxString::Replace replaces all).  Each id is loaded once (the same
 * LIB_SYMBOL comes back for it on both passes).
 */
export function rescueSymbolLinker(rescueNick: string, rescueText: string, libSymbol: (libId: string) => N | null, cacheFind: ((name: string) => N | null) | null): SymbolLinker {
  const loaded = new Map<string, RelinkPart | null>();
  return (id) => {
    if (loaded.has(id)) return loaded.get(id)!;
    const { nick, item } = splitLibId(id);
    let part: RelinkPart | null = null;
    if (nick === rescueNick) { const flat = projectSymbol(rescueText, item); if (flat) { try { part = { ident: id, part: embedSymbol(id, flat) }; } catch { part = null; } } }
    else { const n = libSymbol(id); if (n) part = { ident: id, part: n }; }
    if (!part && cacheFind) { const n = cacheFind(id.replace(/:/g, "_")); if (n) part = { ident: str(n[1]), part: n }; }
    loaded.set(id, part); return part;
  };
}

/**
 * SCH_SCREEN::UpdateSymbolLinks on one screen (eeschema/sch_screen.cpp), the symbols in the order the screen's tree
 * gives them (Items().OfType( SCH_SYMBOL_T )): every symbol removed, clearLibSymbols(), then per symbol:
 *   - m_libSymbols already holds GetSchSymbolLibraryName() (the (lib_name …), else the lib id, filed by an earlier
 *     symbol of this loop): SetLibSymbol( copy of it );
 *   - !GetLibId().IsValid() (no nickname or no item name; the GUI call passes no aLegacyLibs): the symbol keeps m_part;
 *   - else `load` (LoadSymbol, then the cache fallback): found, it is Flatten()ed, inserted in m_libSymbols under
 *     GetSchSymbolLibraryName() and made the symbol's m_part; not found, the symbol keeps m_part.
 * Then the closing Append( symbol ) of each, in the same order, puts each m_part back into the screen's library under
 * GetSchSymbolLibraryName(): a different definition already there takes a matching "<item>_<n>" entry
 * (getLibSymbolNameMatches) or a new one, and the symbol gets that (lib_name …).  `renames` is PerformAction's
 * SetLibId on the rescued symbols, done before.  `lib` is the screen's (lib_symbols …) before the call; without
 * `load` no lib id is loaded (LEGACY_RESCUER: legacy ids are never valid).  The result is each symbol's link and the
 * screen's library as KiCad rebuilds it.
 */
export function updateSymbolLinksScreen(symbols: RelinkSymbol[], lib: Map<string, N>, renames: Map<string, string>, load?: SymbolLinker): { symbols: RelinkResult[]; lib: Map<string, N> } {
  // an entry is the m_part copied in (new LIB_SYMBOL( *m_part )): its own m_name / m_libId (`ident`, the name it was
  // read under) and its content; LIB_SYMBOL::Compare with IDENTITY compares both, SaveSymbol writes it under the key
  type Entry = RelinkPart;
  const body = (n: N): string => K().serialize(libSymbolAs(n, "\u0000"));
  const same = (a: Entry, b: Entry): boolean => a.ident === b.ident && body(a.part) === body(b.part);
  const map = new Map<string, Entry>(); const out: RelinkResult[] = [];
  const sortedKeys = (): string[] => [...map.keys()].sort(wxStringCmp);   // std::map< wxString, … > order
  // the link loop: each symbol's lib id after PerformAction and its m_part
  const linked = symbols.map((s) => {
    const was = s.libName || s.libId, partNode = s.part !== undefined ? (s.part ? s.part.part : null) : lib.get(was) || null;   // m_part: the screen's copy the symbol was linked to
    let part: Entry | null = s.part !== undefined ? s.part : partNode ? { ident: str(partNode[1]), part: partNode } : null;
    const libId = renames.has(s.libId) ? renames.get(s.libId)! : s.libId;
    const key = s.libName || libId, hit = map.get(key);
    if (hit) part = hit;   // SetLibSymbol( new LIB_SYMBOL( *it->second ) )
    else if (load) {
      const { nick, item } = splitLibId(libId);
      if (nick && item) { const tmp = load(libId); if (tmp) { map.set(key, tmp); part = tmp; } }   // m_libSymbols.insert( { name, Flatten() } ), SetLibSymbol
    }
    return { s, partNode, part, libId };
  });
  for (const l of linked) {
    const { s, partNode, libId } = l; let part = l.part;
    let libName = s.libName; const key = libName || libId;
    let at: string | null = null;
    if (part) {
      const found = map.get(key);
      if (!found) { map.set(key, part); at = key; }
      else if (same(found, part)) at = key;
      else {
        // getLibSymbolNameMatches: the lib_id itself, then every "<item>_<integer>" entry; each compared with the
        // symbol's part renamed to that entry's name (SetName: m_name and the lib id's item name)
        const item = splitLibId(libId).item, matches: string[] = [];
        if (map.has(libId)) matches.push(libId);
        for (const k of sortedKeys()) if (k.startsWith(item + "_") && wxToLong(k.slice(item.length + 1))) matches.push(k);
        let newName = "";
        for (const m of matches) { const f = map.get(m)!; if (same(f, { ident: f.ident, part: part.part })) { newName = m; break; } }
        if (!newName) {
          let cnt = 1; while (map.has(`${item}_${cnt}`)) cnt++;
          newName = `${item}_${cnt}`; part = { ident: newName, part: part.part }; map.set(newName, part);   // SetLibId( LIB_ID( "", newName ) ), SetName( newName ); the symbol's m_part is that copy (SetLibSymbol( Flatten() ))
        }
        libName = newName; at = newName;   // SetSchSymbolLibraryName( newName )
      }
    }
    const def = at ? libSymbolAs(map.get(at)!.part, at) : null;
    out.push({ id: s.id, libId, libName, key: at, def, changed: libId !== s.libId || libName !== s.libName || (!!def && (!partNode || K().serialize(def) !== K().serialize(partNode))), part });
  }
  const written = new Map<string, N>(); for (const k of sortedKeys()) written.set(k, libSymbolAs(map.get(k)!.part, k));
  return { symbols: out, lib: written };
}

/**
 * After LEGACY_RESCUER's PerformAction (SetLibId( LIB_ID( "", new name ) ) on every symbol of a renamed name) the GUI's
 * SCH_SCREENS::UpdateSymbolLinks( nullptr ) runs per screen (updateSymbolLinksScreen): every symbol of a legacy id (no
 * nickname, so !IsValid and no aLegacyLibs) is reported invalid and keeps its own m_part: KiCad 10 does not reach the
 * cache fallback here; the closing Append files each m_part.
 */
export function legacyRelinkScreen(symbols: RelinkSymbol[], lib: Map<string, N>, renames: Map<string, string>): { symbols: RelinkResult[]; lib: Map<string, N> } {
  return updateSymbolLinksScreen(symbols, lib, renames);
}

/**
 * One screen's changes for the rescue's SCH_SCREENS::UpdateSymbolLinks calls: WriteRescueLibrary (LEGACY_RESCUER and
 * SYMBOL_LIB_TABLE_RESCUER alike) runs it, then SCH_EDITOR_CONTROL::rescueProject (on demand) runs it again, so each
 * screen is relinked twice, each pass in the order its tree then visits the symbols (screenTree: KiCad's R-tree from
 * load, updateSymbolLinksPass), the second starting from what the first left (each symbol's lib_id, (lib_name …) and
 * m_part).  `load` is the library lookup of the symbol library table rescue (none for LEGACY_RESCUER).  The result:
 * each symbol whose link or copy changed (its lib_id, its (lib_name …), its copy filed in front), then the screen's
 * library made exactly what the last Append filed (clearLibSymbols(): an entry no symbol is filed under any more, an
 * old lib_id-named copy as much as a (lib_name …) one, is gone), as one LIB_SYMBOLS change.
 */
export function relinkChanges(doc: KDoc, renames: Map<string, string>, displayed = 1, load?: SymbolLinker, ctx: OpenContext = {}): { id: string; kind: string; typeName: string; sexpr: string }[] {
  const { tree, of, cleaned } = screenTree(doc, displayed, ctx);
  const read = (it: KItem): RelinkSymbol => { const ln = K().kid(it.node, "lib_name"); return { id: it.id, libId: String((K().kid(it.node, "lib_id") || [])[1] ?? ""), libName: ln ? String(ln[1]) : null }; };
  const order1 = removeSymbolsPass(tree, of);
  const first = updateSymbolLinksScreen(order1.map(read), doc.lib as Map<string, N>, renames, load);
  const after = new Map(first.symbols.map((r) => [r.id, r]));
  // each symbol Appended again with the m_part it was just linked to (its box with that library symbol)
  const s = ctx.settings || DEFAULT_BOX_SETTINGS, ip = (doc as unknown as { instancePath?: string | null }).instancePath || rootPathOf(doc);
  appendSymbolsPass(tree, of, order1, (it) => { const r = after.get(it.id); return r ? treeKey(it, s, { doc, stage: "final", path: ip, lib: r.part ? (r.part.part as SNode) : null }) : null; });
  const order2 = removeSymbolsPass(tree, of);
  const plan = updateSymbolLinksScreen(order2.map((it) => { const r = after.get(it.id)!; return { id: r.id, libId: r.libId, libName: r.libName, part: r.part }; }), first.lib, new Map(), load);
  const planOf = new Map(plan.symbols.map((r) => [r.id, r]));
  appendSymbolsPass(tree, of, order2, (it) => { const r = planOf.get(it.id); return r ? treeKey(it, s, { doc, stage: "final", path: ip, lib: r.part ? (r.part.part as SNode) : null }) : null; });
  // rescueProject's RecalculateConnections( nullptr, GLOBAL_CLEANUP ): SCHEMATIC::CleanUp on every screen, its commit
  // pushed.  The sheet is the open's (`cleaned`: what KiCad holds in memory, which this change writes, as the first
  // change after the open saves it), cleaned again on the relinked tree.
  const cleanedAgain = openCleanUp(cleaned, tree, of, Infinity, s);
  const list: { id: string; kind: string; typeName: string; sexpr: string }[] = sheetChanges(doc, cleanedAgain) as unknown as { id: string; kind: string; typeName: string; sexpr: string }[];
  for (const r of plan.symbols) {
    const it = doc.items.get(r.id); if (!it) continue;
    const was = read(it), wasDef = (doc.lib as Map<string, N>).get(was.libName || was.libId) || null;
    if (r.libId === was.libId && r.libName === was.libName && (!r.def || (wasDef && K().serialize(r.def) === K().serialize(wasDef)))) continue;
    const node = K().cloneNode(it.node) as N, lid = K().kid(node, "lib_id") as N | null;
    if (lid) lid[1] = r.libId; else node.splice(1, 0, ["lib_id", r.libId]);
    const ln = K().kid(node, "lib_name") as N | null;
    if (r.libName === null) { if (ln) node.splice(node.indexOf(ln), 1); }
    else if (ln) ln[1] = r.libName; else node.splice(node.indexOf(K().kid(node, "lib_id") as N), 0, ["lib_name", r.libName]);
    list.push({ id: it.id, kind: "MODIFIED", typeName: "SCH_SYMBOL", sexpr: (r.def ? "(lib_symbols " + K().serialize(r.def) + ") " : "") + K().serialize(node) });
  }
  const was = doc.lib as Map<string, N>;
  const sameLib = was.size === plan.lib.size && [...plan.lib].every(([k, n]) => was.has(k) && K().serialize(was.get(k)!) === K().serialize(n));
  if (!sameLib) list.push(K().libSymbolsChange(plan.lib, K().serialize) as unknown as { id: string; kind: string; typeName: string; sexpr: string });
  return list;
}
/** LEGACY_RESCUER's relink (relinkChanges without a library load). */
export function legacyRelinkChanges(doc: KDoc, renames: Map<string, string>, displayed = 1, ctx: OpenContext = {}): { id: string; kind: string; typeName: string; sexpr: string }[] {
  return relinkChanges(doc, renames, displayed, undefined, ctx);
}

/** The KICAD_T an item of the screen is (the parser's class for its keyword; a two-point polyline is read as a SCH_LINE). */
export function schItemType(it: KItem): number | null {
  switch (it.kind) {
    case "symbol": return KICAD_T.SCH_SYMBOL_T;
    case "wire": case "bus": return KICAD_T.SCH_LINE_T;
    case "polyline": { const pts = K().kid(it.node, "pts"); return pts && K().kids(pts, "xy").length === 2 ? KICAD_T.SCH_LINE_T : KICAD_T.SCH_SHAPE_T; }
    case "rectangle": case "circle": case "arc": case "bezier": case "ellipse": case "ellipse_arc": return KICAD_T.SCH_SHAPE_T;
    case "junction": return KICAD_T.SCH_JUNCTION_T;
    case "no_connect": return KICAD_T.SCH_NO_CONNECT_T;
    case "bus_entry": return KICAD_T.SCH_BUS_WIRE_ENTRY_T;
    case "label": return KICAD_T.SCH_LABEL_T;
    case "global_label": return KICAD_T.SCH_GLOBAL_LABEL_T;
    case "hierarchical_label": return KICAD_T.SCH_HIER_LABEL_T;
    case "netclass_flag": case "directive_label": return KICAD_T.SCH_DIRECTIVE_LABEL_T;
    case "text": return KICAD_T.SCH_TEXT_T;
    case "text_box": return KICAD_T.SCH_TEXTBOX_T;
    case "image": return KICAD_T.SCH_BITMAP_T;
    case "table": return KICAD_T.SCH_TABLE_T;
    case "rule_area": return KICAD_T.SCH_RULE_AREA_T;
    case "sheet": return KICAD_T.SCH_SHEET_T;
    case "group": return KICAD_T.SCH_GROUP_T;
    default: return null;   // (net_chain …) is no SCH_ITEM of the screen
  }
}

/**
 * The tree key of an item: SCH_ITEM::GetBoundingBox() and GetPenWidth() in IU for the types sch-item-box.ts ports
 * (itemTreeKey); any other item the canvas' extent of it in IU (100 nm), pen 0.  The tree's shape only depends on the
 * boxes once a node splits (a screen of more than 16 items).
 */
const treeKey = (it: KItem, s: BoxSettings, kc: KeyContext = {}): { box: Box; pen: number } => {
  const k = itemTreeKey(it, s, kc); if (k) return k;
  const b = it.bbox; if (!b) return { box: [0, 0, 0, 0], pen: 0 };
  const x = kiRound(b[0] * 10000), y = kiRound(b[1] * 10000);
  return { box: [x, y, kiRound(b[2] * 10000) - x, kiRound(b[3] * 10000) - y], pen: 0 };
};
/** An item whose own text or a child's (a field, a sheet pin, a table cell) names a font: (font (face …)). */
const hasFace = (n: unknown): boolean => Array.isArray(n) && (n[0] === "face" || n.some((c) => Array.isArray(c) && hasFace(c)));
/** The root sheet's path ("/<root uuid>"): CurrentSheet() while OpenProjectFiles relinks the screens. */
const rootPathOf = (doc: KDoc): string | null => {
  const ip = (doc as unknown as { instancePath?: string | null }).instancePath;
  if (ip) { const seg = ip.split("/").filter(Boolean)[0]; return seg ? "/" + seg : null; }
  const u = (doc as unknown as { uuid?: string }).uuid; return u ? "/" + u : null;
};
/** The key of `it` at each stage of the open (ScreenEntry.key). */
const stagedKey = (doc: KDoc, it: KItem, s: BoxSettings) => (stage: "parse" | "linked" | "open" | "final"): { box: Box; pen: number } => {
  const ip = (doc as unknown as { instancePath?: string | null }).instancePath;
  const path = stage === "open" ? rootPathOf(doc) : stage === "final" ? ip || rootPathOf(doc) : null;
  return treeKey(it, s, { doc, stage, path });
};

/** How the project was opened, for a screen's tree: the root screen's file version (FixupJunctionsAfterImport runs
 *  below SEXPR_SCHEMATIC_IMPLIED_JUNCTIONS_VERSION; the screen's own when not given) and the project's box settings. */
export interface OpenContext { rootVersion?: number; settings?: BoxSettings }

/** The screen's EE_RTREE as KiCad has it once the project is open (loadedScreenTree over the items in file order,
 *  with the open's fixup and cleanup, openCleanUp). */
export function screenTree(doc: KDoc, displayed = 1, ctx: OpenContext = {}): { tree: EERTree<KItem>; of: Map<KItem, ScreenEntry<KItem>>; cleaned: KDoc } {
  const s = ctx.settings || DEFAULT_BOX_SETTINGS, entries: ScreenEntry<KItem>[] = [];
  for (const it of doc.items.values()) { const type = schItemType(it); if (type !== null) entries.push({ item: it, type, box: [0, 0, 0, 0], pen: 0, key: stagedKey(doc, it, s), faced: hasFace(it.node) }); }
  const version = ctx.rootVersion ?? Number((doc as unknown as { version?: number }).version || 0);
  let cleaned = doc;
  const r = loadedScreenTree(entries, displayed, (tree, of) => { cleaned = openCleanUp(doc, tree, of, version, s); });
  return { tree: r.tree, of: r.of, cleaned };
}

/**
 * What the open leaves in memory and KiCad writes with the next save (SCH_EDIT_FRAME::OpenProjectFiles:
 * FixupJunctionsAfterImport below SEXPR_SCHEMATIC_IMPLIED_JUNCTIONS_VERSION, then RecalculateConnections( &dummy,
 * GLOBAL_CLEANUP ), pushed with SKIP_UNDO | SKIP_SET_DIRTY: not on the undo list and the frame not marked modified, so
 * the cleaned screens are only written once something else is changed; SaveProject then writes every screen), as the
 * changes that make the sheet so.  Empty for a file KiCad wrote.
 */
export function openCleanupChanges(doc: KDoc, displayed = 1, ctx: OpenContext = {}): KChange[] {
  return sheetChanges(doc, screenTree(doc, displayed, ctx).cleaned);
}

/** The screen's symbols in the order SCH_SCREEN::Items().OfType( SCH_SYMBOL_T ) visits them once the project is open. */
export function screenSymbolOrder(doc: KDoc, displayed = 1, ctx: OpenContext = {}): KItem[] {
  return screenTree(doc, displayed, ctx).tree.ofType(KICAD_T.SCH_SYMBOL_T);
}
