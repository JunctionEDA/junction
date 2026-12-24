// system/format.ts — the two documents of multi-board design: a system (`.jsys`) and a harness (`.jhar`).
//
// A SYSTEM puts several boards of the project together (Altium's multi-board project, Cadence's system
// connectivity): where each board sits in space, and how they are connected, either straight through mating
// connectors (a mezzanine, a backplane, a card edge) or through a harness.  The connectivity across the boards
// (system/check.ts) is worked out from the boards as they are now, so renaming a net on one board shows at once as
// a mismatch on the connection.  A JSON item document (web/shared/itemdoc/itemdoc.ts) whose `junction` kind is
// "system".  Its items:
//
//   system   one item, id "system": { name?, units: "mm" }
//   board    a board of the project in the system
//            { name, docId, path, order, x, y, z (mm), rot (degrees, about z, as KiCad turns: counter-clockwise on
//              screen), flip (the board upside down: its back faces up), hidden? }
//   link     two board connectors that mate
//            { name, order, a: { board: <board item id>, ref }, b: { board, ref },
//              mapping: "straight" | "reverse" | "swap_rows" | "custom", pins?: [[pinA, pinB], …] (custom),
//              gap? (mm between the two boards' facing surfaces when the link stacks them) }
//   harness  a harness document of the project between the boards: { name, docId, path, order }
//            (each of its connectors says which board connector it plugs into, below)
//   waiver   a check message somebody looked at and accepted: { key, note? }
//
// A HARNESS is the wiring between connectors (Altium's Harness Design): connectors, splices and flying leads,
// the wires between their pins, the cables that bundle wires, and the other parts that go into it.  From it come
// the wiring diagram, the layout and manufacturing drawing, the wire cut list and the harness BOM (system/
// harness.ts).  Kind "harness".  Its items:
//
//   harness    one item, id "harness": { title?, revision?, company?, drawnBy?, units: "mm", allowance? (mm added
//              to every wire's cut length for stripping, default 10) }
//   connector  { name ("X1"), kind: "connector" | "splice" | "flying", order, pins (count), pinNames?: string[],
//              mpn?, manufacturer?, description?, terminal?: { mpn?, manufacturer? }, gender?: "plug" | "receptacle",
//              x, y (its place on the wiring diagram, mm), mates?: { board: <board docId>, ref, boardName? } (the board
//              connector it plugs into: pin n meets the board's pin n), length? (mm from the bundle's start, for
//              the layout drawing; worked out from the wires when absent) }
//   wire       { name ("W1"), order, from: { conn: <connector id>, pin }, to: { conn, pin }, signal?, color?
//              ("RD", "BK/WH" …), gauge? (AWG), length? (mm, end to end), mpn?, cable?: <cable id> }
//   cable      { name ("C1"), order, cores, shield?, mpn?, manufacturer?, description?, color?, length? (mm) }
//   part       anything else in the harness: { name, order, mpn?, manufacturer?, description, qty, unit?: "pcs" | "mm" }
//
// Pins are numbers counted from 1 as strings ("1", "2" …) so a board connector's pads ("A1", "S1") can be met
// too.  Pure: no DOM, no network.  Unknown item types and keys are kept as they are.
import { byOrder, newId, newItemDoc, orderBetween, serializeItemDoc, type Item, type ItemDoc, type JsonObject } from "../../../shared/itemdoc/itemdoc";

export const SYSTEM_KIND = "system";
export const SYSTEM_EXT = ".jsys";
export const SYSTEM_ITEM_ID = "system";
export const SYSTEM_DOC_TYPE = "system";

export const HARNESS_KIND = "harness";
export const HARNESS_EXT = ".jhar";
export const HARNESS_ITEM_ID = "harness";
export const HARNESS_DOC_TYPE = "harness";

export type Mapping = "straight" | "reverse" | "swap_rows" | "custom";
export const MAPPINGS: { id: Mapping; title: string; note: string }[] = [
  { id: "straight", title: "Straight", note: "pin n meets pin n (a header in its socket, a mezzanine pair)" },
  { id: "reverse", title: "Reversed", note: "pin n meets pin N + 1 − n (one connector turned round)" },
  { id: "swap_rows", title: "Rows swapped", note: "a two-row connector seen from the other side: 1 meets 2, 3 meets 4 …" },
  { id: "custom", title: "Custom", note: "the pin pairs listed in the link" },
];

export interface BoardRef extends JsonObject { board: string; ref: string }
export interface SystemBoard extends Item { type: "board"; name: string; docId: string; path: string; order: string; x: number; y: number; z: number; rot: number; flip: boolean; hidden?: boolean }
export interface SystemLink extends Item { type: "link"; name: string; order: string; a: BoardRef; b: BoardRef; mapping: Mapping; pins?: [string, string][]; gap?: number }
export interface SystemHarness extends Item { type: "harness"; name: string; docId: string; path: string; order: string }
export interface Waiver extends Item { type: "waiver"; key: string; note?: string }

export interface PinRef extends JsonObject { conn: string; pin: string }
export type ConnectorKind = "connector" | "splice" | "flying";
export interface HarnessConnector extends Item {
  type: "connector"; name: string; kind: ConnectorKind; order: string; pins: number; pinNames?: string[];
  mpn?: string; manufacturer?: string; description?: string; terminal?: { mpn?: string; manufacturer?: string };
  gender?: "plug" | "receptacle"; x: number; y: number; mates?: { board: string; ref: string; boardName?: string }; length?: number;
}
export interface HarnessWire extends Item {
  type: "wire"; name: string; order: string; from: PinRef; to: PinRef; signal?: string; color?: string; gauge?: number; length?: number; mpn?: string; cable?: string;
}
export interface HarnessCable extends Item { type: "cable"; name: string; order: string; cores: number; shield?: boolean; mpn?: string; manufacturer?: string; description?: string; color?: string; length?: number }
export interface HarnessPart extends Item { type: "part"; name: string; order: string; mpn?: string; manufacturer?: string; description: string; qty: number; unit?: "pcs" | "mm" }

const is = <T extends Item>(t: string) => (i: Item | undefined): i is T => !!i && i.type === t;
export const isBoard = is<SystemBoard>("board"), isLink = is<SystemLink>("link"), isSysHarness = is<SystemHarness>("harness");
export const isConnector = is<HarnessConnector>("connector"), isWire = is<HarnessWire>("wire"), isCable = is<HarnessCable>("cable"), isPart = is<HarnessPart>("part");
const ofType = <T extends Item>(doc: ItemDoc, pred: (i: Item) => i is T): T[] => byOrder(Array.from(doc.items.values()).filter(pred));

export const boardsOf = (d: ItemDoc): SystemBoard[] => ofType(d, isBoard);
export const linksOf = (d: ItemDoc): SystemLink[] => ofType(d, isLink);
export const harnessesOf = (d: ItemDoc): SystemHarness[] => ofType(d, isSysHarness);
export const waiversOf = (d: ItemDoc): Waiver[] => Array.from(d.items.values()).filter((i): i is Waiver => i.type === "waiver" && typeof i.key === "string");
export const connectorsOf = (d: ItemDoc): HarnessConnector[] => ofType(d, isConnector);
export const wiresOf = (d: ItemDoc): HarnessWire[] => ofType(d, isWire);
export const cablesOf = (d: ItemDoc): HarnessCable[] => ofType(d, isCable);
export const partsOf = (d: ItemDoc): HarnessPart[] => ofType(d, isPart);

export const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
export const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : d);

export interface SystemSettings { name: string; units: string }
export function systemSettings(d: ItemDoc): SystemSettings { const s = d.items.get(SYSTEM_ITEM_ID) || ({} as Item); return { name: str(s.name), units: str(s.units, "mm") }; }
export interface HarnessSettings { title: string; revision: string; company: string; drawnBy: string; date: string; allowance: number }
export function harnessSettings(d: ItemDoc): HarnessSettings {
  const s = d.items.get(HARNESS_ITEM_ID) || ({} as Item);
  return { title: str(s.title), revision: str(s.revision), company: str(s.company), drawnBy: str(s.drawnBy), date: str(s.date), allowance: Math.max(0, num(s.allowance, 10)) };
}

/** The text of a new system: what is uploaded as its first snapshot. */
export function newSystemText(name = ""): string {
  return serializeItemDoc(newItemDoc(SYSTEM_KIND, [{ id: SYSTEM_ITEM_ID, type: "system", units: "mm", ...(name ? { name } : {}) }]));
}
/** The text of a new harness. */
export function newHarnessText(title = ""): string {
  return serializeItemDoc(newItemDoc(HARNESS_KIND, [{ id: HARNESS_ITEM_ID, type: "harness", units: "mm", allowance: 10, ...(title ? { title } : {}) }]));
}

/** The pin a link meets on b for pin `pin` of a (null: no pin there), for a connector of `count` pins. */
export function matePin(link: Pick<SystemLink, "mapping" | "pins">, pin: string, count: number): string | null {
  const n = Number(pin);
  switch (link.mapping) {
    case "reverse": return Number.isInteger(n) && n >= 1 && n <= count ? String(count + 1 - n) : null;
    case "swap_rows": return Number.isInteger(n) && n >= 1 && n <= count ? String(n % 2 ? n + 1 : n - 1) : null;
    case "custom": { const hit = (link.pins || []).find((p) => str(p[0]) === pin); return hit ? str(hit[1]) : null; }
    default: return pin;
  }
}

/** The next free name with a prefix ("J" → "J3" when J1 and J2 are taken). */
export function nextName(taken: Iterable<string>, prefix: string): string {
  const set = new Set(taken); let n = 1; while (set.has(prefix + n)) n++; return prefix + n;
}
/** An order key after every item of a list. */
export function orderAfter(items: { order?: unknown }[]): string {
  let last: string | null = null; for (const i of items) if (typeof i.order === "string" && (!last || i.order > last)) last = i.order;
  return orderBetween(last, null);
}
export { newId };

/** A system board's place as a 2D + z transform, for the checks and the views. */
export interface Placement { x: number; y: number; z: number; rot: number; flip: boolean }
export const placementOf = (b: Partial<SystemBoard>): Placement => ({ x: num(b.x), y: num(b.y), z: num(b.z), rot: num(b.rot), flip: b.flip === true });

/** Wire colours by their IEC 60757 codes, for the drawings and the editor. */
export const WIRE_COLORS: Record<string, string> = {
  BK: "#1F1F1F", BN: "#7B4A1E", RD: "#D42A2A", OG: "#F07F17", YE: "#F2D21B", GN: "#2E9E44", BU: "#2D62C8", VT: "#7E3FB8",
  GY: "#8C8C8C", WH: "#F4F4F4", PK: "#F29CC0", GD: "#C9A227", TQ: "#2BB5B0", SR: "#BFC3C7", GNYE: "#7DBB33",
};
export const COLOR_NAMES: Record<string, string> = { BK: "black", BN: "brown", RD: "red", OG: "orange", YE: "yellow", GN: "green", BU: "blue", VT: "violet", GY: "grey", WH: "white", PK: "pink", GD: "gold", TQ: "turquoise", SR: "silver", GNYE: "green/yellow" };
/** The colours of a wire's code ("BK/WH" → black with a white stripe), first the base. */
export function wireColors(code: string | undefined): string[] {
  const parts = str(code).toUpperCase().split(/[/\-+ ]+/).filter(Boolean);
  const out = parts.map((p) => WIRE_COLORS[p]).filter(Boolean) as string[];
  return out.length ? out : ["#6B7280"];
}
/** The cross-section of an AWG gauge, mm². */
export const awgArea = (g: number): number => Math.round((Math.PI / 4) * Math.pow(0.127 * Math.pow(92, (36 - g) / 39), 2) * 1000) / 1000;
/** A gauge's current rating with the wire in a bundle, A (MIL-W-5088 bundled ratings, rounded down). */
const AWG_AMPS: Record<number, number> = { 32: 0.3, 30: 0.5, 28: 0.8, 26: 1.3, 24: 2, 22: 3, 20: 5, 18: 7, 16: 10, 14: 15, 12: 20, 10: 30, 8: 45 };
export function awgAmps(g: number): number {
  if (AWG_AMPS[g] !== undefined) return AWG_AMPS[g];
  const ks = Object.keys(AWG_AMPS).map(Number).sort((a, b) => a - b);
  const lo = ks.filter((k) => k <= g).pop(), hi = ks.find((k) => k >= g);
  return lo === undefined ? AWG_AMPS[ks[0]] : hi === undefined ? AWG_AMPS[ks[ks.length - 1]] : AWG_AMPS[hi];
}
