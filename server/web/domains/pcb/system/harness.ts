// system/harness.ts — what a harness document (format.ts) yields: its checks, the wire cut list, the harness bill
// of materials and the bundle lengths of the layout drawing.  The drawings themselves are system/drawing.ts.
//
// Checks (codes): wire_end (a wire's end on a connector or pin that is not there), pin_shared (two wires in one
// terminal of a connector that is not a splice), wire_spec (a wire without gauge, colour or length), cable_cores
// (more wires in a cable than it has cores), cable_missing, cable_short (a wire in a cable shorter than the
// cable), mpn_missing (a connector or cable without a part number), self_loop, open_pins (info: pins with no
// wire), harness_pins / connector_missing (a connector that plugs into a board connector with another pin count,
// or one that is not there: needs the boards).  Pure.
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { partOf, type BoardFacts } from "./boards";
import { awgAmps, awgArea, cablesOf, COLOR_NAMES, connectorsOf, harnessSettings, partsOf, str, num, wiresOf, type HarnessConnector, type HarnessWire } from "./format";

export type Severity = "error" | "warning" | "info";
export interface HarnessMessage { severity: Severity; code: string; text: string; item?: string }

/** The pins a connector has, by name: "1" … "n", or its own pin names when it gives them. */
export function pinList(c: HarnessConnector): string[] {
  const n = Math.max(0, Math.floor(num(c.pins)));
  return Array.from({ length: n }, (_, i) => String(i + 1));
}
export const pinLabel = (c: HarnessConnector, pin: string): string => { const i = Number(pin) - 1; const nm = c.pinNames && c.pinNames[i]; return nm ? `${pin} ${nm}` : pin; };
export const endText = (conns: Map<string, HarnessConnector>, e: { conn: string; pin: string } | undefined): string => { const c = e && conns.get(e.conn); return c ? `${c.name}.${e!.pin}` : "?"; };

export interface HarnessInputs { boards?: Map<string, BoardFacts | null>; boardNames?: Map<string, string> }

export function checkHarness(d: ItemDoc, inp: HarnessInputs = {}): HarnessMessage[] {
  const out: HarnessMessage[] = []; const add = (m: HarnessMessage) => out.push(m);
  const conns = connectorsOf(d), wires = wiresOf(d), cables = cablesOf(d);
  const byId = new Map(conns.map((c) => [c.id, c])); const cableById = new Map(cables.map((c) => [c.id, c]));
  const uses = new Map<string, HarnessWire[]>();
  for (const w of wires) {
    const nm = w.name || w.id;
    for (const [end, e] of [["from", w.from], ["to", w.to]] as const) {
      const c = e && byId.get(str(e.conn));
      if (!c) { add({ severity: "error", code: "wire_end", text: `Wire ${nm}: its ${end} end is on no connector.`, item: w.id }); continue; }
      if (!pinList(c).includes(str(e.pin))) { add({ severity: "error", code: "wire_end", text: `Wire ${nm}: ${c.name} has no pin ${str(e.pin)} (it has ${c.pins}).`, item: w.id }); continue; }
      const k = `${c.id}|${str(e.pin)}`; const l = uses.get(k) || []; l.push(w); uses.set(k, l);
    }
    if (w.from && w.to && w.from.conn === w.to.conn && str(w.from.pin) === str(w.to.pin)) add({ severity: "warning", code: "self_loop", text: `Wire ${nm} starts and ends on the same pin.`, item: w.id });
    const miss = [!w.gauge && "gauge", !w.color && "colour", !(num(w.length) > 0) && "length"].filter(Boolean);
    if (miss.length) add({ severity: "warning", code: "wire_spec", text: `Wire ${nm} has no ${miss.join(", ")}.`, item: w.id });
    if (w.cable && !cableById.has(w.cable)) add({ severity: "error", code: "cable_missing", text: `Wire ${nm} is in a cable that is not in the harness.`, item: w.id });
  }
  for (const [k, l] of uses) {
    const c = byId.get(k.split("|")[0])!;
    if (l.length > 1 && c.kind !== "splice") add({ severity: "warning", code: "pin_shared", text: `${c.name}.${k.split("|")[1]} has ${l.length} wires in one terminal (${l.map((w) => w.name || w.id).join(", ")}). Use a splice.`, item: c.id });
  }
  for (const c of conns) {
    if (c.kind === "connector" && !c.mpn) add({ severity: "warning", code: "mpn_missing", text: `${c.name} has no part number.`, item: c.id });
    if (c.kind === "connector") {
      const open = pinList(c).filter((p) => !uses.has(`${c.id}|${p}`));
      if (open.length && open.length < pinList(c).length) add({ severity: "info", code: "open_pins", text: `${c.name}: pin${open.length > 1 ? "s" : ""} ${open.join(", ")} ${open.length > 1 ? "have" : "has"} no wire.`, item: c.id });
      else if (open.length && pinList(c).length) add({ severity: "warning", code: "open_pins", text: `${c.name} has no wires.`, item: c.id });
    }
    if (c.mates && c.mates.board && inp.boards) {
      const f = inp.boards.get(c.mates.board); const bn = (inp.boardNames && inp.boardNames.get(c.mates.board)) || "the board";
      if (f === undefined) continue;
      const p = partOf(f, c.mates.ref);
      if (!f || !p) add({ severity: "error", code: "connector_missing", text: `${c.name} plugs into ${c.mates.ref} on ${bn}, which is not there.`, item: c.id });
      else if (p.pins.length !== c.pins) add({ severity: "error", code: "harness_pins", text: `${c.name} has ${c.pins} pins but ${p.ref} on ${bn} has ${p.pins.length}.`, item: c.id });
    }
  }
  for (const cb of cables) {
    const inIt = wires.filter((w) => w.cable === cb.id);
    if (inIt.length > num(cb.cores)) add({ severity: "error", code: "cable_cores", text: `Cable ${cb.name} has ${cb.cores} cores but ${inIt.length} wires are in it.`, item: cb.id });
    if (!cb.mpn) add({ severity: "warning", code: "mpn_missing", text: `Cable ${cb.name} has no part number.`, item: cb.id });
    for (const w of inIt) if (num(cb.length) > 0 && num(w.length) > 0 && num(w.length) < num(cb.length)) add({ severity: "warning", code: "cable_short", text: `Wire ${w.name || w.id} (${w.length} mm) is shorter than its cable ${cb.name} (${cb.length} mm).`, item: w.id });
  }
  const rank = { error: 0, warning: 1, info: 2 } as const;
  return out.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

// ---------------------------------------------------------------- the cut list

export interface WireRow { id: string; name: string; from: string; to: string; signal: string; color: string; colorName: string; gauge: string; area: string; length: number; cut: number; cable: string; terminalFrom: string; terminalTo: string; amps: string }
export function wireTable(d: ItemDoc): WireRow[] {
  const set = harnessSettings(d); const conns = new Map(connectorsOf(d).map((c) => [c.id, c])); const cables = new Map(cablesOf(d).map((c) => [c.id, c]));
  return wiresOf(d).map((w) => {
    const g = num(w.gauge); const len = num(w.length);
    const col = str(w.color).toUpperCase();
    const term = (e: { conn: string } | undefined) => { const c = e && conns.get(e.conn); return c && c.terminal && c.terminal.mpn ? c.terminal.mpn : c && c.kind === "splice" ? "splice" : c && c.kind === "flying" ? "tinned" : ""; };
    return {
      id: w.id, name: w.name || w.id, from: endText(conns, w.from), to: endText(conns, w.to), signal: str(w.signal), color: col,
      colorName: col.split("/").map((p) => COLOR_NAMES[p] || p.toLowerCase()).join("/"), gauge: g ? `${g} AWG` : "", area: g ? `${awgArea(g)} mm²` : "",
      length: len, cut: len > 0 ? Math.round(len + set.allowance) : 0, cable: (w.cable && cables.get(w.cable)?.name) || "", terminalFrom: term(w.from), terminalTo: term(w.to), amps: g ? `${awgAmps(g)} A` : "",
    };
  });
}

// ---------------------------------------------------------------- the bill of materials

export interface HarnessBomLine { item: number; kind: "connector" | "terminal" | "splice" | "wire" | "cable" | "part"; qty: number; unit: "pcs" | "mm"; mpn: string; manufacturer: string; description: string; refs: string[] }
export function harnessBom(d: ItemDoc): HarnessBomLine[] {
  const set = harnessSettings(d);
  const lines = new Map<string, HarnessBomLine>();
  const put = (key: string, l: Omit<HarnessBomLine, "item">) => { const had = lines.get(key); if (had) { had.qty += l.qty; had.refs.push(...l.refs); } else lines.set(key, { item: 0, ...l, refs: [...l.refs] }); };
  const wires = wiresOf(d); const used = new Map<string, number>();
  for (const w of wires) for (const e of [w.from, w.to]) if (e) used.set(e.conn, (used.get(e.conn) || 0) + 1);
  for (const c of connectorsOf(d)) {
    if (c.kind === "flying") continue;
    if (c.kind === "splice") { put(`s|${c.mpn || ""}`, { kind: "splice", qty: 1, unit: "pcs", mpn: str(c.mpn), manufacturer: str(c.manufacturer), description: str(c.description) || "Splice", refs: [c.name] }); continue; }
    put(`c|${c.mpn || c.description || c.pins}`, { kind: "connector", qty: 1, unit: "pcs", mpn: str(c.mpn), manufacturer: str(c.manufacturer), description: str(c.description) || `Connector housing, ${c.pins} positions${c.gender ? ", " + c.gender : ""}`, refs: [c.name] });
    if (c.terminal && c.terminal.mpn && used.get(c.id)) put(`t|${c.terminal.mpn}`, { kind: "terminal", qty: used.get(c.id)!, unit: "pcs", mpn: c.terminal.mpn, manufacturer: str(c.terminal.manufacturer || c.manufacturer), description: "Crimp terminal", refs: [c.name] });
  }
  for (const w of wires) {
    if (w.cable) continue;
    const g = num(w.gauge), col = str(w.color).toUpperCase(), len = num(w.length);
    put(`w|${w.mpn || ""}|${g}|${col}`, { kind: "wire", qty: len > 0 ? Math.round(len + set.allowance) : 0, unit: "mm", mpn: str(w.mpn), manufacturer: "", description: `Wire${g ? `, ${g} AWG (${awgArea(g)} mm²)` : ""}${col ? `, ${col.split("/").map((p) => COLOR_NAMES[p] || p.toLowerCase()).join("/")}` : ""}`, refs: [w.name || w.id] });
  }
  for (const cb of cablesOf(d)) {
    const inIt = wires.filter((w) => w.cable === cb.id);
    const len = num(cb.length) > 0 ? num(cb.length) : Math.max(0, ...inIt.map((w) => num(w.length)));
    put(`k|${cb.mpn || cb.description || cb.cores}`, { kind: "cable", qty: Math.round(len), unit: "mm", mpn: str(cb.mpn), manufacturer: str(cb.manufacturer), description: str(cb.description) || `Cable, ${cb.cores} cores${cb.shield ? ", shielded" : ""}`, refs: [cb.name] });
  }
  for (const p of partsOf(d)) put(`p|${p.mpn || p.description}|${p.unit || "pcs"}`, { kind: "part", qty: num(p.qty, 1), unit: p.unit === "mm" ? "mm" : "pcs", mpn: str(p.mpn), manufacturer: str(p.manufacturer), description: str(p.description), refs: [p.name] });
  const order = ["connector", "terminal", "splice", "cable", "wire", "part"];
  const out = [...lines.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.refs[0].localeCompare(b.refs[0], undefined, { numeric: true }));
  out.forEach((l, i) => { l.item = i + 1; });
  return out;
}

const csvCell = (s: string | number) => { const t = String(s); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
export function harnessBomCsv(d: ItemDoc): string {
  const rows = [["Item", "Qty", "Unit", "Part number", "Manufacturer", "Description", "References"].join(",")];
  for (const l of harnessBom(d)) rows.push([l.item, l.qty, l.unit, l.mpn, l.manufacturer, l.description, l.refs.join(" ")].map(csvCell).join(","));
  return rows.join("\n") + "\n";
}
export function wireTableCsv(d: ItemDoc): string {
  const rows = [["Wire", "From", "To", "Signal", "Colour", "Gauge", "Length (mm)", "Cut length (mm)", "Cable", "Terminal from", "Terminal to"].join(",")];
  for (const w of wireTable(d)) rows.push([w.name, w.from, w.to, w.signal, w.color, w.gauge, w.length || "", w.cut || "", w.cable, w.terminalFrom, w.terminalTo].map(csvCell).join(","));
  return rows.join("\n") + "\n";
}

// ---------------------------------------------------------------- the layout: branches and their lengths

/** One branch of the bundle between two connectors: the wires in it and its length (the longest wire). */
export interface Branch { a: string; b: string; wires: string[]; length: number; cables: string[] }
export interface HarnessLayout { root: string | null; branches: Branch[] }
export function harnessLayout(d: ItemDoc): HarnessLayout {
  const conns = connectorsOf(d); const cables = new Map(cablesOf(d).map((c) => [c.id, c]));
  const m = new Map<string, Branch>();
  for (const w of wiresOf(d)) {
    if (!w.from || !w.to || w.from.conn === w.to.conn) continue;
    const [a, b] = [w.from.conn, w.to.conn].sort(); const k = a + "|" + b;
    const br = m.get(k) || { a, b, wires: [], length: 0, cables: [] };
    br.wires.push(w.id); br.length = Math.max(br.length, num(w.length));
    const cb = w.cable && cables.get(w.cable); if (cb && !br.cables.includes(cb.name)) br.cables.push(cb.name);
    m.set(k, br);
  }
  const branches = [...m.values()];
  const deg = new Map<string, number>(); for (const br of branches) { deg.set(br.a, (deg.get(br.a) || 0) + br.wires.length); deg.set(br.b, (deg.get(br.b) || 0) + br.wires.length); }
  const root = conns.length ? [...conns].sort((x, y) => (deg.get(y.id) || 0) - (deg.get(x.id) || 0) || x.order.localeCompare(y.order))[0].id : null;
  return { root, branches };
}
