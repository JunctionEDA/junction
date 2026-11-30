// system/diagram.ts — the geometry of a harness's wiring diagram: where each connector's box, each pin row and each
// wire is, in diagram millimetres (a connector's x, y is the top left of its box; Y down).
//
// One layout for everything that shows the diagram: the Harness Editor draws it and picks from it, and the
// drawing (fab/harness-drawing.ts) plots the same boxes and wires on the sheet, so what a person arranges is what
// is printed.  A connector is a table of its pins; a splice is a dot every wire on it meets; a flying lead is a row
// of open ends.  A wire leaves its pin on the side that faces the other end and runs square (out, across, in),
// the wires of one branch side by side.  Pure.
import type { ItemDoc } from "../../../shared/itemdoc/itemdoc";
import { cablesOf, connectorsOf, num, str, wiresOf, type HarnessConnector, type HarnessWire } from "./format";
import { pinList } from "./harness";

type Pt = [number, number];
export const BOX_W = 36, HEAD_H = 8, ROW_H = 4.2, PIN_COL = 8, SPLICE_R = 1.6, STUB = 5;

export interface ConnectorShape { id: string; box: [number, number, number, number]; kind: string; rows: { pin: string; y: number }[] }
export interface WireShape { id: string; pts: Pt[]; label: Pt; color: string; name: string }
export interface CableShape { id: string; name: string; at: Pt; rx: number; ry: number; label: string }
export interface Diagram { connectors: ConnectorShape[]; wires: WireShape[]; cables: CableShape[]; extent: [number, number, number, number] }

export function connectorBox(c: HarnessConnector): [number, number, number, number] {
  const x = num(c.x), y = num(c.y);
  if (c.kind === "splice") return [x - SPLICE_R * 2, y - SPLICE_R * 2, x + SPLICE_R * 2, y + SPLICE_R * 2];
  const n = Math.max(1, pinList(c).length);
  return [x, y, x + BOX_W, y + HEAD_H + n * ROW_H];
}
/** Where a wire meets a pin: the left and right ends of its row (a splice: its centre). */
export function pinAnchor(c: HarnessConnector, pin: string): { left: Pt; right: Pt } {
  if (c.kind === "splice") { const p: Pt = [num(c.x), num(c.y)]; return { left: p, right: p }; }
  const i = Math.max(0, pinList(c).indexOf(pin)); const y = num(c.y) + HEAD_H + (i + 0.5) * ROW_H;
  return { left: [num(c.x), y], right: [num(c.x) + BOX_W, y] };
}

export function wiringDiagram(d: ItemDoc): Diagram {
  const conns = connectorsOf(d); const byId = new Map(conns.map((c) => [c.id, c]));
  const connectors: ConnectorShape[] = conns.map((c) => {
    const box = connectorBox(c);
    return { id: c.id, box, kind: c.kind, rows: c.kind === "splice" ? [] : pinList(c).map((pin, i) => ({ pin, y: box[1] + HEAD_H + (i + 0.5) * ROW_H })) };
  });
  // wires of one branch side by side: a lane each across the gap
  const lanes = new Map<string, HarnessWire[]>();
  for (const w of wiresOf(d)) { const k = [str(w.from && w.from.conn), str(w.to && w.to.conn)].sort().join("|"); const l = lanes.get(k) || []; l.push(w); lanes.set(k, l); }
  const wires: WireShape[] = []; const cableHits = new Map<string, Pt[]>();
  for (const l of lanes.values()) l.forEach((w, k) => {
    const a = byId.get(str(w.from && w.from.conn)), b = byId.get(str(w.to && w.to.conn)); if (!a || !b) return;
    const pa = pinAnchor(a, str(w.from.pin)), pb = pinAnchor(b, str(w.to.pin));
    const ca = connectorBox(a), cb = connectorBox(b);
    const aMid = (ca[0] + ca[2]) / 2, bMid = (cb[0] + cb[2]) / 2;
    let pts: Pt[];
    if (a.id === b.id) {   // a loop back on the same connector: out, down, back in
      const s = pa.right, e = pb.right, x = s[0] + STUB + 2 + k * 1.4; pts = [s, [x, s[1]], [x, e[1]], e];
    } else {
      const rightward = bMid >= aMid;
      const s = rightward ? pa.right : pa.left, e = rightward ? pb.left : pb.right;
      const dir = rightward ? 1 : -1;
      const s1: Pt = [s[0] + dir * (a.kind === "splice" ? 0 : STUB), s[1]], e1: Pt = [e[0] - dir * (b.kind === "splice" ? 0 : STUB), e[1]];
      const n = l.length; const mid = (s1[0] + e1[0]) / 2 + (k - (n - 1) / 2) * 1.4 * dir;
      pts = Math.abs(s[1] - e[1]) < 1e-6 ? [s, e] : [s, s1, [mid, s1[1]], [mid, e1[1]], e1, e];
    }
    const label: Pt = pts.length > 2 ? [(pts[1][0] + pts[2][0]) / 2, pts[1][1]] : [(pts[0][0] + pts[1][0]) / 2, pts[0][1]];
    wires.push({ id: w.id, pts, label, color: str(w.color), name: w.name || w.id });
    if (w.cable) { const at: Pt = pts.length > 3 ? [pts[2][0], (pts[2][1] + pts[3][1]) / 2] : label; const h = cableHits.get(w.cable) || []; h.push(at); cableHits.set(w.cable, h); }
  });
  const cables: CableShape[] = [];
  for (const cb of cablesOf(d)) {
    const hits = cableHits.get(cb.id); if (!hits || !hits.length) continue;
    const xs = hits.map((p) => p[0]), ys = hits.map((p) => p[1]);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    cables.push({ id: cb.id, name: cb.name, at: [cx, cy], rx: Math.max(2.5, (Math.max(...xs) - Math.min(...xs)) / 2 + 2), ry: Math.max(3, (Math.max(...ys) - Math.min(...ys)) / 2 + 2.5), label: `${cb.name}${cb.mpn ? " " + cb.mpn : ""}${cb.shield ? " (shielded)" : ""}` });
  }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const grow = (x: number, y: number) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
  for (const c of connectors) { grow(c.box[0], c.box[1] - 5); grow(c.box[2], c.box[3]); }
  for (const w of wires) for (const p of w.pts) grow(p[0], p[1]);
  for (const c of cables) { grow(c.at[0] - c.rx, c.at[1] - c.ry - 4); grow(c.at[0] + c.rx, c.at[1] + c.ry); }
  if (!Number.isFinite(x0)) { x0 = 0; y0 = 0; x1 = 100; y1 = 60; }
  return { connectors, wires, cables, extent: [x0, y0, x1, y1] };
}

/** What is under a point of the diagram: a pin (conn|pin), a connector, a wire, or nothing. */
export function pickDiagram(g: Diagram, d: ItemDoc, p: Pt, tol = 1.2): { kind: "pin" | "connector" | "wire" | "cable"; id: string; pin?: string } | null {
  for (const c of g.connectors) {
    const b = c.box;
    if (p[0] < b[0] - tol || p[0] > b[2] + tol || p[1] < b[1] - tol || p[1] > b[3] + tol) continue;
    if (c.kind === "splice") return { kind: "pin", id: c.id, pin: "1" };
    for (const r of c.rows) if (Math.abs(p[1] - r.y) <= ROW_H / 2 && (p[0] < b[0] + PIN_COL || p[0] > b[2] - PIN_COL)) return { kind: "pin", id: c.id, pin: r.pin };
    return { kind: "connector", id: c.id };
  }
  const seg = (a: Pt, b: Pt) => { const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy; const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0; return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]); };
  for (const c of g.cables) if (((p[0] - c.at[0]) / c.rx) ** 2 + ((p[1] - c.at[1]) / c.ry) ** 2 <= 1.15 && ((p[0] - c.at[0]) / c.rx) ** 2 + ((p[1] - c.at[1]) / c.ry) ** 2 >= 0.6) return { kind: "cable", id: c.id };
  let best: { id: string; d: number } | null = null;
  for (const w of g.wires) for (let i = 1; i < w.pts.length; i++) { const dd = seg(w.pts[i - 1], w.pts[i]); if (dd <= tol && (!best || dd < best.d)) best = { id: w.id, d: dd }; }
  void d;
  return best ? { kind: "wire", id: best.id } : null;
}

/** Where a new connector goes: right of everything there is, at the top. */
export function freeSpot(d: ItemDoc): Pt {
  const conns = connectorsOf(d); if (!conns.length) return [30, 40];
  let x1 = -Infinity, y0 = Infinity; for (const c of conns) { const b = connectorBox(c); x1 = Math.max(x1, b[2]); y0 = Math.min(y0, b[1]); }
  return [Math.round(x1 + 80), Math.round(y0)];
}
