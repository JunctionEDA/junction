// system/boards.ts — what a system needs to know of each of its boards: the outline, the thickness, every part
// as a body in space and, for the connectors, each pin and the net on it.
//
// Read from the board document as it is (the canvas's parsed KDoc: the editor's, the MCP host's, the harness's),
// in the board's own millimetres with Y down.  `systemBoard()` is what the checks, the 3D view, the layout view,
// the drawings and the MCP tools all take, so they agree.  Pure: no DOM; needs the canvas only to parse.
import { boardShape, footprintBody, footprintCourtyard, type Pt } from "../exports/board-geometry";

/** One pad of a connector, where it is and the net on it ("" when none). */
export interface PinFact { pin: string; net: string; x: number; y: number }
/** A part of a board. */
export interface PartFact {
  ref: string; value: string; lib: string; side: "front" | "back"; x: number; y: number; rot: number;
  /** the part's outline on its face (board mm), its height above that face */
  pts: Pt[]; height: number;
  /** a connector: a footprint whose library, reference or value says it is one (J, P, CN, X, CON …) */
  connector: boolean;
  /** the pins, by pad number in pad order (several pads of one number are one pin: the first) */
  pins: PinFact[];
  mpn: string;
}
export interface BoardFacts {
  /** the outline's extent [x0, y0, x1, y1] */
  box: [number, number, number, number];
  /** the outline as closed loops (the first the outer one when there is one) */
  outline: Pt[][];
  thickness: number;
  parts: PartFact[];
  /** every net of the board that has a pad */
  nets: string[];
  title: string;
}

const num = (v: unknown, d = 0): number => (typeof v === "number" && Number.isFinite(v) ? v : d);
const r3 = (v: number): number => Math.round(v * 1000) / 1000;

/** A footprint's own point on the board (the canvas's turn: counter-clockwise on screen, Y down). */
export function onBoard(at: { x: number; y: number; rot: number }, p: Pt): Pt {
  const a = (at.rot * Math.PI) / 180, co = Math.cos(a), si = Math.sin(a);
  return [at.x + p[0] * co + p[1] * si, at.y - p[0] * si + p[1] * co];
}

const CONNECTOR_LIB = /connector|conn_|header|socket|usb|terminal|jst|molex|hirose|samtec|wurth.*(wr-|pin)|idc|fpc|ffc|rj45|barrel|pinheader|pinsocket|card.?edge|edge.?conn|m\.?2|mezz/i;
/** Whether a footprint is a connector: the library or the reference says so. */
export function isConnectorPart(ref: string, lib: string, value = ""): boolean {
  if (/^(J|P|CN|CON|X|XS|XP|JP?)\d/i.test(ref) && !/^JP\d/i.test(ref)) return true;
  return CONNECTOR_LIB.test(lib) || /^(conn|header|usb|socket)/i.test(value);
}

function padNet(pad: SNode): string {
  for (const k of pad) if (Array.isArray(k) && k[0] === "net") { const n = k[k.length - 1]; return typeof n === "string" ? n : ""; }
  return "";
}
function propertyOf(node: SNode, name: string): string {
  for (const k of node) if (Array.isArray(k) && k[0] === "property" && String(k[1]).toLowerCase() === name.toLowerCase()) return typeof k[2] === "string" ? k[2] : "";
  return "";
}

/** The facts of a board document. */
export function systemBoard(doc: KDoc, title = ""): BoardFacts {
  let shape: ReturnType<typeof boardShape> | null = null;
  try { shape = boardShape(doc); } catch { shape = null; }
  const outline: Pt[][] = shape ? shape.outlines.flatMap((o) => [o.contour]) : [];
  let box: [number, number, number, number] = shape && Number.isFinite(shape.bbox[0]) ? shape.bbox : (doc.bbox || [0, 0, 100, 80]);
  if (!(box[2] > box[0]) || !(box[3] > box[1])) box = [0, 0, 100, 80];
  if (!outline.length) outline.push([[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]]);
  const parts: PartFact[] = []; const nets = new Set<string>();
  for (const it of doc.items.values()) {
    if (it.kind !== "footprint") continue;
    const at = { x: num(it.x), y: num(it.y), rot: num(it.rot) };
    const side: "front" | "back" = it.layer === "B.Cu" ? "back" : "front";
    const pins: PinFact[] = []; const seen = new Set<string>();
    for (const c of it.node) {
      if (!Array.isArray(c) || c[0] !== "pad") continue;
      const pin = typeof c[1] === "string" ? c[1] : String(c[1]);
      const net = padNet(c); if (net) nets.add(net);
      if (!pin || seen.has(pin)) continue; seen.add(pin);
      let lx = 0, ly = 0; for (const k of c) if (Array.isArray(k) && k[0] === "at") { lx = num(k[1]); ly = num(k[2]); }
      const [x, y] = onBoard(at, [lx, ly]);
      pins.push({ pin, net, x: r3(x), y: r3(y) });
    }
    let body: ReturnType<typeof footprintBody> = null;
    try { body = footprintBody(it, true); } catch { body = null; }
    let pts: Pt[] = body ? body.pts : [];
    let height = body ? num(body.height) : 0;
    if (!pts.length) {
      const cy = footprintCourtyard(it, side === "back" ? "B" : "F");
      if (cy) pts = [[cy[0], cy[1]], [cy[2], cy[1]], [cy[2], cy[3]], [cy[0], cy[3]]];
      else if (pins.length) { const xs = pins.map((p) => p.x), ys = pins.map((p) => p.y); pts = [[Math.min(...xs) - 0.5, Math.min(...ys) - 0.5], [Math.max(...xs) + 0.5, Math.min(...ys) - 0.5], [Math.max(...xs) + 0.5, Math.max(...ys) + 0.5], [Math.min(...xs) - 0.5, Math.max(...ys) + 0.5]]; }
    }
    if (body && body.solids) for (const s of body.solids) height = Math.max(height, s.k === "prism" ? num(s.z1) : s.k === "cyl" ? num(s.z) + num(s.r) : 0);
    const ref = it.ref || "", lib = it.lib || "", value = it.value || "";
    const pinCompare = (a: PinFact, b: PinFact) => { const na = Number(a.pin), nb = Number(b.pin); return Number.isFinite(na) && Number.isFinite(nb) ? na - nb : a.pin.localeCompare(b.pin, undefined, { numeric: true }); };
    parts.push({ ref, value, lib, side, x: r3(at.x), y: r3(at.y), rot: at.rot, pts, height: r3(height), connector: isConnectorPart(ref, lib, value), pins: pins.sort(pinCompare), mpn: propertyOf(it.node, "MPN") || propertyOf(it.node, "Manufacturer_Part_Number") });
  }
  parts.sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
  const tb = (doc as unknown as { titleBlock?: { title?: string } }).titleBlock;
  return { box, outline, thickness: Math.max(0.1, num(doc.thickness, 1.6)), parts, nets: [...nets].sort(), title: title || (tb && tb.title) || "" };
}

/** A board's connectors. */
export const connectorsOfBoard = (b: BoardFacts): PartFact[] => b.parts.filter((p) => p.connector);
export const partOf = (b: BoardFacts | null | undefined, ref: string): PartFact | null => (b && b.parts.find((p) => p.ref === ref)) || null;
