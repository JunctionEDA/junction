// canvas/pin-planning.ts — ours (forum request "FPGA and MCU pin planning"): a device's pinout as a CSV.
//
//   - Symbol from Pinout (Symbol Editor, File > Import > Symbol from Pinout CSV...): a vendor's package / pinout file
//     (an FPGA package file, an STM32CubeMX pinout export, a hand-made table) becomes a symbol: one unit, or one unit
//     per I/O bank plus a power unit; power pins on top, ground below, the rest left and right; pins of the same
//     power net stacked.  With a signal column, pins can take their signal's name and unused I/O can be left off.
//   - Pin delays (board, Tools > Import Pad-to-Die Delays...): a package delay or length table (the vendor's flight
//     times per ball) written to a footprint's pads as (die_delay ps) / (die_length mm), which length tuning and the
//     Net Inspector already count.
//
// Pure: no DOM, no editor state.  The editors pick the file and commit what these return.

import { setPadChild } from "./pad-model";

export interface CsvTable { header: string[]; rows: string[][]; sep: string }

/** Split one line of delimited text, quotes and doubled quotes honoured. */
export function splitLine(line: string, sep: string): string[] {
  const out: string[] = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"' && cur.trim() === "") { q = true; cur = ""; }
    else if (c === sep) { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  out.push(cur.trim()); return out;
}

/** The column names each role is known by (lower case, spaces and punctuation dropped), in order of preference. */
const ALIASES: Record<string, string[]> = {
  number: ["pin", "pinnumber", "pinno", "ball", "ballnumber", "ballid", "number", "pad", "padnumber", "position", "pos", "pinball", "bump"],
  name: ["pinname", "name", "ballname", "padname", "function", "pinfunction", "defaultfunction"],
  type: ["type", "pintype", "iotype", "electricaltype", "direction", "dir", "kind"],
  bank: ["bank", "iobank", "bankno", "banknumber", "bankname", "group", "port", "unit"],
  signal: ["label", "signal", "signalname", "net", "netname", "userlabel", "assignment", "usage", "use"],
  delay: ["delay", "pindelay", "packagedelay", "delayps", "flighttime", "tracedelay", "mintracedelayps", "maxtracedelayps", "mintracedelay", "maxtracedelay", "pkgdelay", "pkgdelayps", "dieDelay".toLowerCase(), "pintodiedelay"],
  length: ["length", "pinlength", "packagelength", "tracelength", "dielength", "pkglength", "pintodielength", "lengthmm", "tracelengthmm", "packagetracelength"],
};
const norm = (s: string): string => String(s || "").toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]/g, "");

/** Which column (index) holds each role, from a header row; -1 for none. */
export function detectColumns(header: string[]): Record<keyof typeof ALIASES, number> {
  const h = header.map(norm), out = {} as Record<string, number>;
  for (const [role, names] of Object.entries(ALIASES)) {
    let at = -1;
    for (const n of names) { const i = h.indexOf(n); if (i >= 0 && !Object.values(out).includes(i)) { at = i; break; } }
    // "Max Trace Delay (ps)" and the like: a header that starts with a known name
    if (at < 0) for (const n of names) { const i = h.findIndex((x, j) => x.startsWith(n) && n.length >= 5 && !Object.values(out).includes(j)); if (i >= 0) { at = i; break; } }
    out[role] = at;
  }
  // a delay column named in ns or a length in mils / inches says so: kept as found, the caller reads the unit
  return out as Record<keyof typeof ALIASES, number>;
}

/**
 * Read a delimited table: the separator (comma, tab or semicolon) from the text, comment and preamble lines skipped
 * (an FPGA package file opens with a few lines about the device), the header being the first line that names a pin
 * column.
 */
export function readTable(text: string): CsvTable | null {
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "" && !/^\s*(#|\/\/|--)/.test(l));
  if (!lines.length) return null;
  const counts = (sep: string) => lines.slice(0, 20).map((l) => splitLine(l, sep).length);
  const sep = [",", "\t", ";"].map((s) => [s, counts(s).filter((n) => n > 1).length] as [string, number]).sort((a, b) => b[1] - a[1])[0][0];
  for (let i = 0; i < lines.length; i++) {
    const cells = splitLine(lines[i], sep); if (cells.length < 2) continue;
    const c = detectColumns(cells);
    if (c.number >= 0) {
      const rows = lines.slice(i + 1).map((l) => splitLine(l, sep)).filter((r) => r.length >= 2 && r[c.number] && !/^total/i.test(r[0]));
      return { header: cells, rows, sep };
    }
  }
  return null;
}

// ---------------------------------------------------------------- pins
export type PinType = "input" | "output" | "bidirectional" | "tri_state" | "passive" | "free" | "unspecified" | "power_in" | "power_out" | "open_collector" | "open_emitter" | "no_connect";
export interface PinoutPin { number: string; name: string; type: PinType; bank: string; signal: string; ground: boolean }

const GROUND = /^(gnd|vss|agnd|dgnd|pgnd|gnda|gndd|vssa|vssd|vss_?\w*|gnd_?\w*|ep|epad|thermal|pad)$/i;
const POWER = /^(vcc|vdd|vccio|vccaux|vccint|vccbram|vccadc|vref|vbat|vddio|vdda|vddd|vcore|avdd|dvdd|avcc|dvcc|vin|vbus|v3v3|3v3|1v8|1v2|5v)/i;
/** A pin's KiCad electrical type from the vendor's type text, else from its name. */
export function pinType(typeText: string, name: string): PinType {
  const t = norm(typeText), n = String(name || "").trim();
  if (/^(nc|noconnect|notconnected|dnc|donotconnect|rsvd|reserved)$/.test(t) || /^(nc|dnc|n\/c)$/i.test(n)) return "no_connect";
  if (/^(gnd|ground|vss)/.test(t) || GROUND.test(n)) return "power_in";
  if (/^(power|pwr|supply|powerin|s|p|vcc|vdd)$/.test(t) || (!t && POWER.test(n))) return "power_in";
  if (/^(powerout|regulatoroutput)$/.test(t)) return "power_out";
  if (/^(i|in|input|clockinput|clk|dedicatedinput)$/.test(t)) return "input";
  if (/^(o|out|output)$/.test(t)) return "output";
  if (/^(io|i\/o|inout|bidir|bidirectional|gpio|userio|multiio)$/.test(t) || /^(io|i\/o)/.test(String(typeText || "").trim().toLowerCase())) return "bidirectional";
  if (/^(od|opendrain|opencollector)$/.test(t)) return "open_collector";
  if (/^(passive|analog|a|analogue)$/.test(t)) return "passive";
  if (/^(reset|boot|config|jtag|dedicated|special|mode)$/.test(t)) return "input";
  if (POWER.test(n)) return "power_in";
  return "bidirectional";
}

/** The pins of a pinout table (each pin number once: a repeated number keeps its first row). */
export function pinoutPins(t: CsvTable): PinoutPin[] {
  const c = detectColumns(t.header); const seen = new Set<string>(); const out: PinoutPin[] = [];
  const at = (r: string[], i: number): string => (i >= 0 && i < r.length ? r[i] : "");
  // every signal-like column (CubeMX has both Signal and a user Label): the first one filled names the pin's use
  const h = t.header.map(norm), sigCols = ALIASES.signal.map((n) => h.indexOf(n)).filter((i) => i >= 0 && i !== c.number && i !== c.name);
  for (const r of t.rows) {
    const number = at(r, c.number).replace(/\s+/g, ""); if (!number || seen.has(number)) continue; seen.add(number);
    const name = at(r, c.name) || number, type = pinType(at(r, c.type), name);
    out.push({ number, name, type, bank: at(r, c.bank), signal: sigCols.map((i) => at(r, i)).find((v) => !!v) || "", ground: type === "power_in" && (GROUND.test(name) || /gnd|ground|vss/i.test(at(r, c.type))) });
  }
  return out;
}

// ---------------------------------------------------------------- the symbol
export interface SymbolOptions {
  /** the symbol's name in the library */
  name: string;
  /** one unit per I/O bank (pins without a bank in the first), power, ground and no-connect pins in a last "Power" unit */
  splitByBank?: boolean;
  /** leave I/O pins with no signal assigned off the symbol (power, ground and dedicated pins stay) */
  onlyUsed?: boolean;
  /** pins with a signal take it as their name */
  signalNames?: boolean;
  /** the Reference prefix (default "U") */
  reference?: string;
  footprint?: string;
  datasheet?: string;
}
const G = 2.54, L = 2.54;   // KiCad's 100 mil grid and pin length
const f = (v: number): string => { const r = Math.round(v * 10000) / 10000; return String(Object.is(r, -0) ? 0 : r); };
const q = (s: string): string => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
const FONT = "(effects (font (size 1.27 1.27)))";
/** Natural order: A2 before A10, ball rows by letter then number. */
const natCmp = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

interface Placed { pin: PinoutPin; x: number; y: number; rot: number; hide: boolean }

/** One unit's pins laid round a box: power on top, ground below, inputs and the first half of the rest left, the rest right. */
function layoutUnit(pins: PinoutPin[], nameOf: (p: PinoutPin) => string): { placed: Placed[]; box: [number, number, number, number] } {
  // pins of the same power net share one place (stacked, all but the first hidden), as KiCad's own libraries do
  const stackKey = (p: PinoutPin) => (p.type === "power_in" || p.type === "no_connect" ? p.type + "|" + nameOf(p).toUpperCase() : "");
  const groups = new Map<string, PinoutPin[]>(); const singles: PinoutPin[] = [];
  for (const p of pins) { const k = stackKey(p); if (!k) { singles.push(p); continue; } const g = groups.get(k); if (g) g.push(p); else groups.set(k, [p]); }
  const top: PinoutPin[][] = [], bottom: PinoutPin[][] = [], nc: PinoutPin[][] = [];
  for (const g of groups.values()) { g.sort((a, b) => natCmp(a.number, b.number)); (g[0].type === "no_connect" ? nc : g[0].ground ? bottom : top).push(g); }
  top.sort((a, b) => natCmp(nameOf(a[0]), nameOf(b[0]))); bottom.sort((a, b) => natCmp(nameOf(a[0]), nameOf(b[0])));
  singles.sort((a, b) => natCmp(nameOf(a), nameOf(b)) || natCmp(a.number, b.number));
  const outs = singles.filter((p) => p.type === "output" || p.type === "power_out" || p.type === "open_collector"), ins = singles.filter((p) => p.type === "input");
  const rest = singles.filter((p) => !outs.includes(p) && !ins.includes(p));
  const left: PinoutPin[][] = ins.map((p) => [p]), right: PinoutPin[][] = outs.map((p) => [p]);
  for (const p of rest) (left.length <= right.length ? left : right).push([p]);
  right.push(...nc);   // no-connect pins at the bottom of the right side
  const rows = Math.max(left.length, right.length, 1), cols = Math.max(top.length, bottom.length);
  const longest = (side: PinoutPin[][]) => side.reduce((m, g) => Math.max(m, nameOf(g[0]).length), 0);
  const snap = (v: number, step: number) => Math.ceil(v / step - 1e-9) * step;
  // the body: room for the left and right names side by side, and for the top and bottom pins (x = ±w/2 on the grid)
  const w = Math.max(snap((longest(left) + longest(right)) * 1.27 + 2 * G, 2 * G), snap((cols + 1) * G, 2 * G), 4 * G);
  // top and bottom pin names run into the body: the side pins start below them
  const topRes = top.length ? snap(longest(top) * 1.27 + G / 2, G) : 0, botRes = bottom.length ? snap(longest(bottom) * 1.27 + G / 2, G) : 0;
  const height = topRes + (rows + 1) * G + botRes;
  const yTop = snap(height / 2, G), yBot = yTop - height;
  const placed: Placed[] = [];
  const side = (list: PinoutPin[][], x: number, rot: number) => list.forEach((g, i) => g.forEach((p, j) => placed.push({ pin: p, x, y: yTop - topRes - (i + 1) * G, rot, hide: j > 0 })));
  side(left, -w / 2 - L, 0); side(right, w / 2 + L, 180);
  const across = (list: PinoutPin[][], y: number, rot: number) => { const x0 = -Math.floor((list.length - 1) / 2) * G; list.forEach((g, i) => g.forEach((p, j) => placed.push({ pin: p, x: x0 + i * G, y, rot, hide: j > 0 }))); };
  across(top, yTop + L, 270); across(bottom, yBot - L, 90);
  return { placed, box: [-w / 2, yTop, w / 2, yBot] };
}

/**
 * A KiCad library symbol (the (symbol …) node's text, for a .kicad_sym) from a pinout's pins.  Units are named after
 * their bank ("Bank 34") and the last one "Power".  Returns the text and how many pins were left off.
 */
export function symbolFromPinout(all: PinoutPin[], o: SymbolOptions): { text: string; units: number; pins: number; omitted: number } {
  const hasSignals = all.some((p) => p.signal);
  const keep = o.onlyUsed && hasSignals ? all.filter((p) => p.signal || p.type === "power_in" || p.type === "power_out" || p.type === "no_connect" || p.type === "input" && !/^(io|gpio|p[a-z]\d)/i.test(p.name)) : all.slice();
  const nameOf = (p: PinoutPin): string => (o.signalNames && p.signal ? p.signal : p.name) || p.number;
  // units: one per bank (in natural order), then power; or all in one
  const units: { name: string; pins: PinoutPin[] }[] = [];
  if (o.splitByBank) {
    const banks = new Map<string, PinoutPin[]>(); const power: PinoutPin[] = [];
    for (const p of keep) { if (p.type === "power_in" || p.type === "power_out" || p.type === "no_connect") { power.push(p); continue; } const b = p.bank || ""; const l = banks.get(b); if (l) l.push(p); else banks.set(b, [p]); }
    for (const b of [...banks.keys()].sort(natCmp)) units.push({ name: b ? (/^\d+$/.test(b) ? `Bank ${b}` : b) : "I/O", pins: banks.get(b)! });
    if (power.length) units.push({ name: "Power", pins: power });
  }
  if (!units.length) units.push({ name: "", pins: keep });
  const nm = o.name || "Device";
  const parts: string[] = [];
  parts.push(`(symbol ${q(nm)} (pin_names (offset 1.016)) (exclude_from_sim no) (in_bom yes) (on_board yes)`);
  const lay = units.map((u) => layoutUnit(u.pins, nameOf));
  const top0 = lay[0].box[1];
  parts.push(`  (property "Reference" ${q(o.reference || "U")} (at 0 ${f(top0 + (lay[0].placed.some((p) => p.rot === 270) ? L + 2.54 : 1.27))} 0) ${FONT})`);
  parts.push(`  (property "Value" ${q(nm)} (at 0 ${f(lay[0].box[3] - (lay[0].placed.some((p) => p.rot === 90) ? L + 2.54 : 1.27))} 0) ${FONT})`);
  parts.push(`  (property "Footprint" ${q(o.footprint || "")} (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))`);
  parts.push(`  (property "Datasheet" ${q(o.datasheet || "")} (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))`);
  parts.push(`  (property "Description" ${q(`Made from a pinout table (${all.length} pins)`)} (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))`);
  units.forEach((u, i) => {
    const { placed, box } = lay[i];
    parts.push(`  (symbol ${q(`${nm}_${i + 1}_1`)}${u.name && units.length > 1 ? ` (unit_name ${q(u.name)})` : ""}`);
    parts.push(`    (rectangle (start ${f(box[0])} ${f(box[1])}) (end ${f(box[2])} ${f(box[3])}) (stroke (width 0.254) (type default)) (fill (type background)))`);
    for (const p of placed) parts.push(`    (pin ${p.pin.type} line (at ${f(p.x)} ${f(p.y)} ${p.rot}) (length ${f(L)})${p.hide ? " (hide yes)" : ""} (name ${q(nameOf(p.pin))} ${FONT}) (number ${q(p.pin.number)} ${FONT}))`);
    parts.push("  )");
  });
  parts.push(")");
  return { text: parts.join("\n"), units: units.length, pins: keep.length, omitted: all.length - keep.length };
}

// ---------------------------------------------------------------- pad-to-die delays
export interface PadDelay { number: string; delayPs?: number; lengthMm?: number }

/**
 * The delays (ps) or lengths (mm) of a package delay table, per pin.  A min / max pair of delay columns gives their
 * mean.  Units in the header are honoured: ns for a delay, mil / in / um for a length.
 */
export function padDelays(t: CsvTable): PadDelay[] {
  const c = detectColumns(t.header); const out: PadDelay[] = [];
  const h = t.header.map((x) => String(x || "").toLowerCase());
  // a min and a max delay column: both, averaged
  const delayCols = h.map((x, i) => [x, i] as [string, number]).filter(([x]) => /delay|flight/.test(x)).map(([, i]) => i);
  const dCols = delayCols.length ? delayCols : c.delay >= 0 ? [c.delay] : [];
  const dScale = (i: number) => (/\bns\b|\(ns\)|_ns/.test(h[i]) ? 1000 : /\bfs\b|\(fs\)/.test(h[i]) ? 0.001 : 1);
  const lScale = c.length >= 0 ? (/mil/.test(h[c.length]) ? 0.0254 : /\(in\)|inch|\bin\b/.test(h[c.length]) ? 25.4 : /\bum\b|µm|micron/.test(h[c.length]) ? 0.001 : 1) : 1;
  const num = (s: string): number => Number(String(s || "").replace(",", ".").replace(/[^0-9eE+\-.]/g, ""));
  for (const r of t.rows) {
    const number = (r[c.number] || "").replace(/\s+/g, ""); if (!number) continue;
    const e: PadDelay = { number };
    const ds = dCols.map((i) => num(r[i]) * dScale(i)).filter((v) => isFinite(v) && v > 0);
    if (ds.length) e.delayPs = ds.reduce((a, b) => a + b, 0) / ds.length;
    if (c.length >= 0) { const v = num(r[c.length]) * lScale; if (isFinite(v) && v > 0) e.lengthMm = v; }
    if (e.delayPs !== undefined || e.lengthMm !== undefined) out.push(e);
  }
  return out;
}

/**
 * A footprint (its parsed node, changed in place) given the table's pad-to-die delays and lengths: each pad whose number
 * the table lists gets (die_delay ps) and/or (die_length mm); with `clear`, the footprint's other pads lose theirs.
 * Returns how many pads took a value and the table's pad numbers the footprint does not have.
 */
export function applyPadDelays(fp: SNode, delays: PadDelay[], opts: { clear?: boolean; delays?: boolean; lengths?: boolean } = {}): { pads: number; missing: string[] } {
  const byNum = new Map(delays.map((d) => [d.number.toUpperCase(), d]));
  const seen = new Set<string>(); let pads = 0;
  const fmt = (v: number) => String(Math.round(v * 1e4) / 1e4);
  const useD = opts.delays !== false, useL = opts.lengths !== false;
  for (const c of fp) {
    if (!Array.isArray(c) || c[0] !== "pad") continue;
    const num = String(c[1] ?? "").toUpperCase(); const d = byNum.get(num);
    if (!d) { if (opts.clear) { if (useD) setPadChild(c as SNode, "die_delay", null); if (useL) setPadChild(c as SNode, "die_length", null); } continue; }
    seen.add(num); let any = false;
    if (useD && d.delayPs !== undefined) { setPadChild(c as SNode, "die_delay", `(die_delay ${fmt(d.delayPs)})`); any = true; }
    if (useL && d.lengthMm !== undefined) { setPadChild(c as SNode, "die_length", `(die_length ${fmt(d.lengthMm)})`); any = true; }
    if (any) pads++;
  }
  return { pads, missing: delays.map((d) => d.number).filter((n) => !seen.has(n.toUpperCase())) };
}
